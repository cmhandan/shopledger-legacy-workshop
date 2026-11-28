const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function addBilledOrder(db, items, coupon = '', status = 'completed') {
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '2021-11-17', customer: 'Walk-in', items, coupon, status,
    subtotal, discount, tax, total
  });
}

function mixedGstItems() {
  return [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, qty: 1 }
  ];
}

test('the printed invoice matches the billed total and GST for a capped rice order', () => {
  const db = { nextOrderId: 1, orders: [] };
  const items = [{ id: 1, name: 'Rice', hsn: '1006', price: 640, qty: 3 }];
  const order = addBilledOrder(db, items, 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual({ total: figures.total, tax: figures.tax }, { total: 1858.50, tax: 88.50 });
  assert.equal(figures.cgst, 44.25);
  assert.equal(figures.sgst, 44.25);
  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 88.50);

  const html = invoice.render(order);
  assert.match(html, /₹1770\.00<\/td><td class="r">5%<\/td><td class="r">₹88\.50/);
  assert.match(html, /Total GST\)<\/td><td class="r">₹88\.50/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹1858\.50/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('checkout apportions the capped coupon before applying each HSN rate', () => {
  const { lines, ...totals } = pricing.computeTotals(mixedGstItems(), 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 157.25,
    cgst: 78.63, sgst: 78.62, total: 2007.25
  });
  assert.deepEqual(lines.map(({ gstPercent, discount, taxable, tax }) => (
    { gstPercent, discount, taxable, tax }
  )), [
    { gstPercent: 5, discount: 75, taxable: 925, tax: 46.25 },
    { gstPercent: 12, discount: 75, taxable: 925, tax: 111 }
  ]);
});

test('invoice uses mixed HSN rates and caps the pre-tax discount', () => {
  const db = { nextOrderId: 1, orders: [] };
  const order = addBilledOrder(db, mixedGstItems(), 'SAVE10');
  const { rows, ...totals } = invoice.computeInvoiceFigures(order);

  assert.deepEqual(totals, {
    subtotal: 2000, discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62, total: 2007.25
  });
  assert.deepEqual(rows.map(({ hsn, gstPercent, lineTax }) => (
    { hsn, gstPercent, lineTax }
  )), [
    { hsn: '1006', gstPercent: 5, lineTax: 46.25 },
    { hsn: '0405', gstPercent: 12, lineTax: 111 }
  ]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice applies the same minimum subtotal and active coupon rules as checkout pricing', () => {
  const items = [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }];

  assert.equal(pricing.computeTotals(items, 'FLAT50').discount, 0);
  assert.equal(invoice.computeInvoiceFigures({ items, coupon: 'FLAT50' }).discount, 0);
  assert.equal(pricing.computeTotals(items, 'DIWALI20').discount, 0);
  assert.equal(invoice.computeInvoiceFigures({ items, coupon: 'DIWALI20' }).discount, 0);
});

test('an invoice reprint uses the billed discount after its coupon expires', () => {
  const items = [{ name: 'Rice', hsn: '1006', price: 1000, qty: 1 }];
  const order = { items, coupon: 'DIWALI20', discount: 200, tax: 40, total: 840 };
  const figures = invoice.computeInvoiceFigures(order);

  assert.equal(figures.discount, 200);
  assert.equal(figures.rows[0].lineTax, 40);
  assert.equal(figures.total, 840);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('an invoice flags a stored discount greater than its subtotal instead of printing negative GST', () => {
  const items = [{ name: 'Rice', hsn: '1006', price: 100, qty: 1 }];
  const order = { items, discount: 150, total: 105, tax: 5 };

  assert.equal(invoice.computeInvoiceFigures(order).tax, 5);
  assert.match(invoice.render(order), /The recorded discount is outside the invoice subtotal/);
});

test('invoice accepts whole, fractional, and zero explicit GST rates like checkout', () => {
  const items = [12, 0.12, 0].map((gstRate) => ({ price: 100, qty: 1, gstRate }));
  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(billed.lines.map((line) => line.tax), [12, 12, 0]);
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [12, 12, 0]);
  assert.equal(billed.total, 324);
  assert.equal(printed.total, 324);
});

test('invoice GST adds up to the sum of rounded line taxes', () => {
  const items = [{ price: 0.03, qty: 1 }, { price: 0.03, qty: 1 }];
  const billed = pricing.computeTotals(items);
  const { rows, ...printed } = invoice.computeInvoiceFigures({ items });

  assert.equal(billed.tax, 0.02);
  assert.equal(billed.total, 0.08);
  assert.deepEqual(rows.map((row) => row.lineTax), [0.01, 0.01]);
  assert.deepEqual(printed, {
    subtotal: 0.06, discount: 0, tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.08
  });
});

test('reconciliation and the invoice notice flag stored GST-only differences', () => {
  const db = { nextOrderId: 1, orders: [] };
  const tea = [{ name: 'Tea', hsn: '0902', price: 500, qty: 1 }];
  const taxOnly = addBilledOrder(db, tea, 'SAVE10');
  taxOnly.tax = 90;
  const matching = addBilledOrder(db, tea);
  const differentTotal = addBilledOrder(db, mixedGstItems(), 'SAVE10');
  differentTotal.total = 1890.50;
  const cancelled = addBilledOrder(db, mixedGstItems(), 'SAVE10', 'cancelled');
  cancelled.total = 1890.50;

  const { rows, ...summary } = reports.getGstReconciliation(db);
  assert.deepEqual(summary, { totalChecked: 3, mismatchCount: 2, totalDelta: 116.75 });
  assert.deepEqual(rows.map(({ orderId, ledgerTax, invoiceTax, ledgerTotal, invoiceTotal, delta, matched }) => (
    { orderId, ledgerTax, invoiceTax, ledgerTotal, invoiceTotal, delta, matched }
  )), [
    { orderId: taxOnly.id, ledgerTax: 90, invoiceTax: 81, ledgerTotal: 531, invoiceTotal: 531, delta: 0, matched: false },
    { orderId: matching.id, ledgerTax: 90, invoiceTax: 90, ledgerTotal: 590, invoiceTotal: 590, delta: 0, matched: true },
    { orderId: differentTotal.id, ledgerTax: 157.25, invoiceTax: 157.25, ledgerTotal: 1890.50, invoiceTotal: 2007.25, delta: 116.75, matched: false }
  ]);
  assert.match(invoice.render(taxOnly), /Accountant Reconciliation Notice:.*Invoice GST \(₹81\.00\).*recorded GST \(₹90\.00\)/);
  assert.match(invoice.render(differentTotal), /Accountant Reconciliation Notice/);
});
