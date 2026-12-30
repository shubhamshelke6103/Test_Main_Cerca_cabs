const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const mongoose = require('mongoose')
const express = require('express')
const jwt = require('jsonwebtoken')
const User = require('../Models/User/user.model')
const Ride = require('../Models/Driver/ride.model')
require('../Models/Driver/driver.model')
const Invoice = require('../Models/User/invoice.model')
const Counter = require('../Models/User/invoiceCounter.model')
const Note = require('../Models/User/invoiceNote.model')
const Settings = require('../Models/Admin/settings.modal')
const { JWT_SECRET } = require('../utils/userAuth')
const { config, profile } = require('./helpers/gstFixtures')
const { prepareBooking, calculateForRide } = require('../utils/gst/rideBilling')
const { ensureInvoiceForRide } = require('../utils/invoice.service')
const { deliverInvoice, requestResend } = require('../utils/invoiceEmail.service')
let mongod, exited, server, base, user, token, settings
before(async () => {
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const root = path.resolve('.settlement-test'); fs.mkdirSync(root, { recursive: true })
  const dbpath = fs.mkdtempSync(path.join(root, 'gst-'))
  mongod = spawn(process.env.MONGOD_BINARY || (process.platform === 'win32' ? 'C:/Program Files/MongoDB/Server/8.0/bin/mongod.exe' : 'mongod'), ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--replSet', 'gstTest', '--logpath', path.join(dbpath, 'mongod.log')], { windowsHide: true, stdio: 'ignore' })
  let spawnError; mongod.on('error', e => { spawnError = e }); exited = new Promise(resolve => mongod.once('exit', resolve))
  let client
  for (let attempt = 0; attempt < 80; attempt++) {
    if (spawnError) throw spawnError
    client = new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, { serverSelectionTimeoutMS: 300 })
    try { await client.connect(); break } catch (e) { await client.close(); if (attempt === 79) throw e; await new Promise(r => setTimeout(r, 100)) }
  }
  await client.db('admin').command({ replSetInitiate: { _id: 'gstTest', members: [{ _id: 0, host: `127.0.0.1:${port}` }] } })
  for (let i = 0; i < 100; i++) { if ((await client.db('admin').command({ hello: 1 })).isWritablePrimary) break; await new Promise(r => setTimeout(r, 100)) }
  await client.close()
  await mongoose.connect(`mongodb://127.0.0.1:${port}/gst_test?replicaSet=gstTest`)
  await Promise.all([User.init(), Ride.init(), Invoice.init(), Counter.init(), Note.init()])
  user = await User.create({ fullName: 'GST Test Rider', email: 'rider@example.test' })
  token = jwt.sign({ id: String(user._id) }, JWT_SECRET)
  settings = { gstInvoicing: { versions: [config()] }, pricingConfigurations: { platformFees: 20, driverCommissions: 80 } }
  await Settings.collection.insertOne(settings)
  process.env.GST_CALCULATIONS_ENABLED = 'true'
  process.env.JWT_SECRET = JWT_SECRET
  const app = express(); app.use(express.json()); app.use('/api/user', require('../Routes/User/paymentHistory.routes'))
  app.use('/admin/gst', require('../Routes/Admin/gst.routes'))
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message, code: error.code }))
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  base = `http://127.0.0.1:${server.address().port}/api/user`
}, { timeout: 60000 })
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  await mongoose.disconnect()
  if (mongod?.pid) { mongod.kill(); await exited }
})
async function api(url, method = 'GET', body, auth = token) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  return { status: response.status, data: await response.json() }
}
async function makeRide(billingType = 'business', method = 'CASH') {
  const data = { rider: user._id, billingType, fare: 100, fareBreakdown: { baseFare: 100, finalFare: 100 }, rideType: 'normal', pickupStateCode: '27', pickupLocation: { type: 'Point', coordinates: [72, 19] }, dropoffLocation: { type: 'Point', coordinates: [72.1, 19.1] }, status: 'completed', paymentMethod: method, paymentStatus: method === 'CASH' ? 'pending' : 'completed', actualEndTime: new Date(), actualDuration: 10, distanceInKm: 2 }
  await prepareBooking({ userId: String(user._id) }, data, settings, String(user._id))
  // Raw insert keeps this fixture independent of unrelated ride dispatch validation.
  const { insertedId } = await Ride.collection.insertOne(data)
  return Ride.findById(insertedId).select('+businessBillingSnapshot +gstConfigSnapshot').populate('rider')
}
test('profile APIs require auth, reject malformed GSTIN and keep format-only profiles unverified', async () => {
  assert.equal((await api('/business-profile', 'GET', null, '')).status, 401)
  assert.equal((await api('/business-profile', 'PUT', { ...profile, gstin: 'bad' })).status, 400)
  const created = await api('/business-profile', 'PUT', { ...profile, verification: { status: 'verified' }, enabled: true })
  assert.equal(created.status, 200); assert.equal(created.data.data.verification.status, 'unverified'); assert.equal(created.data.data.enabled, false)
  assert.equal((await api('/business-profile/status', 'PATCH', { enabled: true })).status, 200)
  assert.equal((await api('/business-profile/verify-gstin', 'POST', {})).status, 503)
  assert.equal((await User.findById(user._id).lean()).businessProfile, undefined)
})
test('normal, scheduled and rental booking snapshots are private, immutable and independent of later profile edits', async () => {
  const ride = await makeRide()
  assert.equal(ride.fare, 105); assert.equal(ride.businessBillingSnapshot.legalName, profile.legalName)
  assert.equal(ride.toJSON().businessBillingSnapshot, undefined)
  assert.equal((await Ride.findById(ride._id).lean()).businessBillingSnapshot, undefined)
  await Ride.updateOne({ _id: ride._id }, { $set: { 'businessBillingSnapshot.legalName': 'tampered', billingType: 'personal' } })
  await api('/business-profile', 'PUT', { ...profile, legalName: 'New Name' })
  const historic = await Ride.findById(ride._id).select('+businessBillingSnapshot')
  assert.equal(historic.businessBillingSnapshot.legalName, profile.legalName); assert.equal(historic.billingType, 'business')
  const data = { billingType: 'business', rideType: 'rental', scheduledAt: new Date(Date.now() + 86400000), fare: 1000, fareBreakdown: { baseFare: 1000 }, pickupStateCode: '27' }
  await prepareBooking({ userId: String(user._id) }, data, settings, user._id)
  assert.equal(data.taxSnapshot.totalPaise, 105000); assert.equal(data.gstConfigSnapshot.version, 1)
  const final = calculateForRide(data, 1100, { baseFare: 1000, distanceFare: 80, timeFare: 20 })
  assert.equal(final.totalPaise, 115500)
  await api('/business-profile/status', 'PATCH', { enabled: false })
  await assert.rejects(makeRide('business'), /Enable a complete/)
  const personal = await makeRide('personal', 'RAZORPAY'); assert.equal(personal.taxSnapshot.taxPaise, 500)
  await api('/business-profile/status', 'PATCH', { enabled: true })
})
test('concurrent invoice requests create one original and immutable tax/recipient totals', async () => {
  const ride = await makeRide()
  const invoices = await Promise.all(Array.from({ length: 12 }, () => ensureInvoiceForRide(ride._id, ride)))
  assert.equal(new Set(invoices.map(i => String(i._id))).size, 1)
  assert.equal(await Invoice.countDocuments({ ride: ride._id }), 1)
  assert.equal(invoices[0].totalAmount, 105)
  assert.match(invoices[0].invoiceNumber, /^CERI\/\d{4}\/\d{6}$/)
  await Invoice.updateOne({ _id: invoices[0]._id }, { $set: { totalAmount: 1, 'taxSnapshot.taxPaise': 1, 'businessSnapshot.legalName': 'Changed', 'companySnapshot.name': 'Changed' } })
  const saved = await Invoice.findById(invoices[0]._id)
  assert.equal(saved.totalAmount, 105); assert.equal(saved.taxSnapshot.taxPaise, 500); assert.notEqual(saved.companySnapshot.name, 'Changed')
  assert.equal((await api(`/rides/${ride._id}/invoice`)).status, 200)
  const stranger = await User.create({ fullName: 'Other', email: 'other@example.test' })
  const otherToken = jwt.sign({ id: String(stranger._id) }, JWT_SECRET)
  for (const endpoint of ['invoice', 'invoice/download', 'invoice/resend']) {
    const r = await fetch(`${base}/rides/${ride._id}/${endpoint}`, { method: endpoint.endsWith('resend') ? 'POST' : 'GET', headers: { Authorization: `Bearer ${otherToken}` } })
    assert.equal(r.status, 404)
  }
  const pdf = await fetch(`${base}/rides/${ride._id}/invoice/download`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(pdf.status, 200); assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-')
})
test('persistent email claim deduplicates concurrent deliveries, retries rejection and quarantines uncertain acceptance', async () => {
  Object.assign(process.env, { SMTP_HOST: 'test.invalid', SMTP_USER: 'test', SMTP_PASS: 'test', SMTP_FROM_EMAIL: 'invoice@example.test' })
  const ride = await makeRide(); const invoice = await ensureInvoiceForRide(ride._id, ride)
  let sends = 0
  const dependencies = { generatePdf: async () => Buffer.from('%PDF-test'), transport: { sendMail: async () => { sends++ } } }
  await Promise.all(Array.from({ length: 8 }, () => deliverInvoice(invoice._id, dependencies)))
  assert.equal(sends, 1); assert.equal((await Invoice.findById(invoice._id)).email.status, 'sent')
  await requestResend(invoice._id)
  await assert.rejects(requestResend(invoice._id), /cooldown|already queued/)
  const rejecting = { ...dependencies, transport: { sendMail: async () => { const e = new Error('temporary'); e.responseCode = 451; throw e } } }
  assert.equal((await deliverInvoice(invoice._id, rejecting)).status, 'failed')
  await Invoice.updateOne({ _id: invoice._id }, { $set: { 'email.nextAttemptAt': new Date(0) } })
  assert.equal((await deliverInvoice(invoice._id, dependencies)).sent, true)
  assert.equal((await Invoice.findById(invoice._id)).email.attempts, 2)
  await Invoice.updateOne({ _id: invoice._id }, { $set: { 'email.nextResendAt': new Date(0) } })
  await requestResend(invoice._id)
  assert.equal((await deliverInvoice(invoice._id, { ...dependencies, transport: { sendMail: async () => { throw new Error('timeout') } } })).status, 'ambiguous')
  assert.equal((await deliverInvoice(invoice._id, dependencies)).skipped, true)
})
test('legacy personal rides stay untaxed and history filters include missing billingType', async () => {
  const ride = await makeRide('personal')
  await Ride.collection.updateOne({ _id: ride._id }, { $unset: { billingType: '', taxSnapshot: '', gstConfigSnapshot: '' }, $set: { fare: 100 } })
  const invoice = await ensureInvoiceForRide(ride._id)
  assert.equal(invoice.totalAmount, 100); assert.equal(invoice.taxSnapshot, null)
  const history = await api('/payments/history?billingType=personal')
  assert.equal(history.status, 200); assert.ok(history.data.data.some(row => row.rideId === String(ride._id)))
})

test('admin authorization, version CAS, correction notes and liability reports', async () => {
  const Admin = require('../Models/User/admin.model')
  const adminId = new mongoose.Types.ObjectId()
  await Admin.collection.insertOne({ _id: adminId, role: 'ADMIN', isActive: true })
  const adminToken = jwt.sign({ id: String(adminId) }, JWT_SECRET)
  const adminApi = async (url, method = 'GET', body, auth = adminToken) => {
    const r = await fetch(base.replace('/api/user', '/admin/gst') + url, { method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, data: await r.json() }
  }
  assert.equal((await adminApi('/configuration', 'GET', null, token)).status, 403)
  const publish = { config: config(), expectedRevision: 0, effectiveFrom: new Date(Date.now() + 86400000).toISOString() }
  const versions = await Promise.all([adminApi('/configuration', 'POST', publish), adminApi('/configuration', 'POST', publish)])
  assert.equal(versions.filter(r => r.status === 201).length, 1)
  assert.equal(versions.filter(r => r.status === 409).length, 1)
  const ride = await makeRide('business', 'RAZORPAY'); const invoice = await ensureInvoiceForRide(ride._id, ride)
  const body = { kind: 'credit', reason: 'Approved fare correction', lines: [{ code: 'baseFare', amountPaise: 6000 }], idempotencyKey: 'correction-first' }
  assert.equal((await adminApi(`/invoices/${invoice._id}/notes`, 'POST', body)).status, 201)
  assert.equal((await adminApi(`/invoices/${invoice._id}/notes`, 'POST', body)).status, 201)
  assert.equal(await Note.countDocuments({ invoice: invoice._id }), 1)
  assert.equal((await adminApi(`/invoices/${invoice._id}/notes`, 'POST', { ...body, idempotencyKey: 'correction-second' })).status, 409)
  assert.equal((await Invoice.findById(invoice._id)).totalAmount, 105)
  const report = await adminApi('/report')
  assert.equal(report.status, 200); assert.ok(report.data.data.some(row => row.collectedTaxPaise > 0))
  assert.equal(report.data.notes.find(n => n._id === 'credit').taxPaise, 300)
})
