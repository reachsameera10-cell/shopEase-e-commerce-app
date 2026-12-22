import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import test, { after, before } from 'node:test'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import request from 'supertest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import Cart from '../models/Cart.js'
import Category from '../models/Category.js'
import Coupon from '../models/Coupon.js'
import Order from '../models/Order.js'
import Product from '../models/Product.js'
import User from '../models/User.js'

const require = createRequire(import.meta.url)
const RazorpayApi = require('../node_modules/razorpay/dist/api.js')
const razorpaySecret = 'integration-razorpay-secret'

let mongoServer
let app

before(async () => {
  mongoServer = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  })

  process.env.NODE_ENV = 'test'
  process.env.MONGODB_URI = mongoServer.getUri()
  process.env.JWT_SECRET = 'admin-commerce-test-secret-at-least-32-characters'
  process.env.CLIENT_URL = 'http://localhost:5173'
  process.env.API_PUBLIC_URL = 'http://localhost:5000'
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture'
  process.env.RAZORPAY_KEY_SECRET = razorpaySecret

  app = (await import('../app.js')).default
  await mongoose.connect(mongoServer.getUri())
})

after(async () => {
  try {
    await mongoose.disconnect()
  } finally {
    if (mongoServer) await mongoServer.stop()
  }
})

function uniqueSuffix() {
  return randomBytes(6).toString('hex')
}

async function createUser(role = 'customer') {
  const suffix = uniqueSuffix()
  const user = await User.create({
    name: `Test ${role}`,
    email: `${role}-${suffix}@example.test`,
    password: 'IntegrationPassword123!',
    role,
  })
  const token = jwt.sign(
    { sub: user._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  return { user, token }
}

async function createShopProduct({ price = 700, stock = 10 } = {}) {
  const suffix = uniqueSuffix()
  const category = await Category.create({
    name: `Test Category ${suffix}`,
    slug: `test-category-${suffix}`,
  })
  const product = await Product.create({
    name: `Test Product ${suffix}`,
    slug: `test-product-${suffix}`,
    description: 'Fixture product for backend integration tests.',
    images: [{ url: 'https://example.test/product.jpg' }],
    price,
    category: category._id,
    stock,
    status: 'active',
  })

  return { category, product }
}

async function createCart(userId, product, quantity = 1) {
  return Cart.create({
    user: userId,
    items: [{ product: product._id, quantity }],
  })
}

function shippingAddress(name = 'Integration Customer') {
  return {
    fullName: name,
    phone: '9876543210',
    street: '123 Test Street',
    apartment: '',
    city: 'Hyderabad',
    state: 'Telangana',
    postalCode: '500001',
    country: 'India',
  }
}

function productRequestBody(categoryId, suffix = uniqueSuffix()) {
  return {
    name: `Admin Product ${suffix}`,
    slug: `admin-product-${suffix}`,
    description: 'Product created by the admin management integration test.',
    images: [{ url: 'https://example.test/admin-product.jpg' }],
    price: 1000,
    discountPrice: 800,
    category: categoryId.toString(),
    stock: 12,
    status: 'draft',
  }
}

function orderFixture({ user, product, status = 'confirmed', paymentMethod = 'cod' }) {
  return Order.create({
    orderNumber: `SE-ADMIN-${uniqueSuffix()}`,
    user: user._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 2,
      unitPrice: product.discountPrice ?? product.price,
    }],
    shippingAddress: shippingAddress(user.name),
    subtotal: (product.discountPrice ?? product.price) * 2,
    shippingCost: 0,
    total: (product.discountPrice ?? product.price) * 2,
    paymentMethod,
    paymentStatus: 'pending',
    status,
    inventoryCommitted: paymentMethod === 'cod',
    statusHistory: [{ status, note: 'Order placed' }],
  })
}

function couponFixture(overrides = {}) {
  const now = Date.now()
  return {
    code: `SAVE${uniqueSuffix()}`.toUpperCase(),
    type: 'percent',
    value: 10,
    minimumOrderAmount: 0,
    startsAt: new Date(now - 60_000),
    expiresAt: new Date(now + 60 * 60_000),
    ...overrides,
  }
}

function mockRazorpay(t, { createOrder, fetchPayment, capturePayment }) {
  t.mock.method(RazorpayApi.prototype, 'post', async function post(params) {
    if (params.url === '/orders') return createOrder(params.data)
    if (params.url.startsWith('/payments/') && params.url.endsWith('/capture')) {
      return capturePayment(params)
    }
    throw new Error('Unexpected mocked Razorpay POST')
  })
  t.mock.method(RazorpayApi.prototype, 'get', async function get(params) {
    if (params.url.startsWith('/payments/')) return fetchPayment(params.url.split('/').pop())
    throw new Error('Unexpected mocked Razorpay GET')
  })
}

function paymentSignature(orderId, paymentId) {
  return createHmac('sha256', razorpaySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex')
}

test('admin manages products and categories with validation and authorization', async () => {
  const { token: adminToken } = await createUser('admin')
  const { token: customerToken } = await createUser()
  const auth = { Authorization: `Bearer ${adminToken}` }

  const categoryBody = {
    name: `Admin Category ${uniqueSuffix()}`,
    slug: `admin-category-${uniqueSuffix()}`,
    description: 'Category management fixture',
    sortOrder: 3,
  }
  const createdCategory = await request(app)
    .post('/api/admin/categories')
    .set(auth)
    .send(categoryBody)
    .expect(201)
  const categoryId = createdCategory.body.category._id
  assert.equal(createdCategory.body.category.name, categoryBody.name)
  assert.equal((await Category.findById(categoryId)).isActive, true)
  const categoryList = await request(app)
    .get('/api/admin/categories')
    .set(auth)
    .expect(200)
  assert.equal(
    categoryList.body.categories.some((category) => category._id === categoryId),
    true,
  )

  await request(app)
    .post('/api/admin/categories')
    .set(auth)
    .send({ ...categoryBody, slug: `invalid-${uniqueSuffix()}`, sortOrder: -1 })
    .expect(400)

  await request(app)
    .post('/api/admin/categories')
    .set(auth)
    .send(categoryBody)
    .expect(409)

  const updatedCategory = await request(app)
    .put(`/api/admin/categories/${categoryId}`)
    .set(auth)
    .send({ name: 'Updated Integration Category', sortOrder: 4 })
    .expect(200)
  assert.equal(updatedCategory.body.category.name, 'Updated Integration Category')
  assert.equal(updatedCategory.body.category.sortOrder, 4)

  const createdProduct = await request(app)
    .post('/api/admin/products')
    .set(auth)
    .send(productRequestBody(categoryId))
    .expect(201)
  const productId = createdProduct.body.product._id
  assert.equal((await Product.findById(productId)).status, 'draft')
  const productList = await request(app)
    .get('/api/admin/products')
    .query({ status: 'draft', search: createdProduct.body.product.name })
    .set(auth)
    .expect(200)
  assert.equal(
    productList.body.products.some((product) => product._id === productId),
    true,
  )

  const invalidProduct = productRequestBody(categoryId)
  invalidProduct.discountPrice = invalidProduct.price
  await request(app)
    .post('/api/admin/products')
    .set(auth)
    .send(invalidProduct)
    .expect(400)

  await request(app)
    .post('/api/admin/products')
    .set(auth)
    .send({ ...productRequestBody(categoryId), images: [] })
    .expect(400)

  await request(app)
    .put(`/api/admin/products/not-an-object-id`)
    .set(auth)
    .send({ status: 'active' })
    .expect(400)

  const updatedProduct = await request(app)
    .put(`/api/admin/products/${productId}`)
    .set(auth)
    .send({ price: 1200, discountPrice: 950, status: 'active' })
    .expect(200)
  assert.equal(updatedProduct.body.product.status, 'active')
  assert.equal(updatedProduct.body.product.price, 1200)
  const activeProduct = await Product.findById(productId)
  assert.equal(activeProduct.discountPrice, 950)

  await request(app)
    .delete(`/api/admin/products/${productId}`)
    .set(auth)
    .expect(200)
  assert.equal((await Product.findById(productId)).status, 'archived')

  await request(app)
    .put(`/api/admin/products/${productId}`)
    .set(auth)
    .send({ status: 'active' })
    .expect(200)
  assert.equal((await Product.findById(productId)).status, 'active')

  await request(app)
    .delete(`/api/admin/categories/${categoryId}`)
    .set(auth)
    .expect(200)
  assert.equal((await Category.findById(categoryId)).isActive, false)

  await request(app)
    .post('/api/admin/products')
    .set(auth)
    .send(productRequestBody(categoryId))
    .expect(400)

  await request(app)
    .put(`/api/admin/categories/${categoryId}`)
    .set(auth)
    .send({ isActive: true })
    .expect(200)
  assert.equal((await Category.findById(categoryId)).isActive, true)

  await request(app)
    .post('/api/admin/categories')
    .set({ Authorization: `Bearer ${customerToken}` })
    .send(categoryBody)
    .expect(403)

  await request(app)
    .get('/api/admin/categories')
    .expect(401)
})

test('admin order transitions enforce allowed states and leave inventory unchanged', async () => {
  const { user: customer } = await createUser()
  const { token: adminToken } = await createUser('admin')
  const { token: customerToken } = await createUser()
  const { product } = await createShopProduct({ price: 400, stock: 8 })
  await Product.updateOne({ _id: product._id }, { $set: { soldCount: 2 } })
  const order = await orderFixture({ user: customer, product })
  const auth = { Authorization: `Bearer ${adminToken}` }

  const orderList = await request(app)
    .get('/api/admin/orders')
    .query({ status: 'confirmed' })
    .set(auth)
    .expect(200)
  assert.equal(
    orderList.body.orders.some((listedOrder) => listedOrder._id === order._id.toString()),
    true,
  )

  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set({ Authorization: `Bearer ${customerToken}` })
    .send({ status: 'processing' })
    .expect(403)
  assert.equal((await Order.findById(order._id)).status, 'confirmed')

  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'delivered' })
    .expect(409)

  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'processing', cashCollected: true })
    .expect(400)

  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'processing' })
    .expect(200)
  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'shipped' })
    .expect(200)
  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'delivered' })
    .expect(200)

  const deliveredOrder = await Order.findById(order._id)
  assert.equal(deliveredOrder.status, 'delivered')
  assert.equal(deliveredOrder.paymentStatus, 'pending')
  assert.deepEqual(
    deliveredOrder.statusHistory.map((entry) => entry.status),
    ['confirmed', 'processing', 'shipped', 'delivered'],
  )

  await request(app)
    .put(`/api/admin/orders/${order._id}/status`)
    .set(auth)
    .send({ status: 'delivered', cashCollected: true })
    .expect(200)
  const paidOrder = await Order.findById(order._id)
  assert.equal(paidOrder.paymentStatus, 'paid')
  assert.equal(paidOrder.statusHistory.at(-1).note, 'Cash received after delivery')

  const unchangedProduct = await Product.findById(product._id)
  assert.equal(unchangedProduct.stock, 8)
  assert.equal(unchangedProduct.soldCount, 2)
})

test('coupon quotes calculate bounded discounts and COD checkout consumes usage', async () => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 700, stock: 5 })
  await createCart(user._id, product, 2)
  const coupon = await Coupon.create(couponFixture({
    code: `PERCENT${uniqueSuffix()}`.toUpperCase(),
    value: 15,
    minimumOrderAmount: 500,
    maximumDiscountAmount: 100,
    usageLimit: 1,
  }))
  const auth = { Authorization: `Bearer ${token}` }

  const quote = await request(app)
    .post('/api/orders/checkout/quote')
    .set(auth)
    .send({ couponCode: coupon.code.toLowerCase() })
    .expect(200)
  assert.equal(quote.body.subtotal, 1400)
  assert.equal(quote.body.discount, 100)
  assert.equal(quote.body.total, 1300)
  assert.equal(quote.body.couponCode, coupon.code)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 0)

  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'cod',
      couponCode: coupon.code,
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const order = await Order.findById(checkout.body.order.id)
  assert.equal(order.discount, 100)
  assert.equal(order.couponConsumed, true)
  assert.equal(order.couponReserved, false)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 1)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Cart.findOne({ user: user._id })).items.length, 0)

  const secondCustomer = await createUser()
  await createCart(secondCustomer.user._id, product, 1)
  const exhaustedCoupon = await request(app)
    .post('/api/orders/checkout/quote')
    .set({ Authorization: `Bearer ${secondCustomer.token}` })
    .send({ couponCode: coupon.code })
    .expect(400)
  assert.match(exhaustedCoupon.body.message, /invalid, expired, or has reached/i)
})

test('coupon quote rejects invalid, expired, minimum-value and ineligible coupons', async () => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 700 })
  const { product: excludedProduct } = await createShopProduct({ price: 700 })
  await createCart(user._id, product, 1)
  const auth = { Authorization: `Bearer ${token}` }

  const expired = await Coupon.create(couponFixture({
    code: `EXPIRED${uniqueSuffix()}`.toUpperCase(),
    expiresAt: new Date(Date.now() - 1),
  }))
  const minimum = await Coupon.create(couponFixture({
    code: `MINIMUM${uniqueSuffix()}`.toUpperCase(),
    minimumOrderAmount: 701,
  }))
  const ineligible = await Coupon.create(couponFixture({
    code: `INELIGIBLE${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 100,
    applicableProducts: [excludedProduct._id],
  }))

  const invalidResponse = await request(app)
    .post('/api/orders/checkout/quote')
    .set(auth)
    .send({ couponCode: 'NOT-A-REAL-COUPON' })
    .expect(400)
  assert.match(invalidResponse.body.message, /invalid, expired, or has reached/i)

  const expiredResponse = await request(app)
    .post('/api/orders/checkout/quote')
    .set(auth)
    .send({ couponCode: expired.code })
    .expect(400)
  assert.match(expiredResponse.body.message, /invalid, expired, or has reached/i)

  const minimumResponse = await request(app)
    .post('/api/orders/checkout/quote')
    .set(auth)
    .send({ couponCode: minimum.code })
    .expect(400)
  assert.match(minimumResponse.body.message, /minimum order/i)

  const ineligibleResponse = await request(app)
    .post('/api/orders/checkout/quote')
    .set(auth)
    .send({ couponCode: ineligible.code })
    .expect(400)
  assert.match(ineligibleResponse.body.message, /does not apply/i)
})

test('fixed coupon discounts only eligible items in a mixed cart', async () => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 700 })
  const { product: excludedProduct } = await createShopProduct({ price: 1200 })
  await createCart(user._id, product, 1)
  const cart = await Cart.findOne({ user: user._id })
  cart.items.push({ product: excludedProduct._id, quantity: 1 })
  await cart.save()
  const coupon = await Coupon.create(couponFixture({
    code: `FIXED${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 1000,
    maximumDiscountAmount: 900,
    applicableProducts: [product._id],
  }))

  const quote = await request(app)
    .post('/api/orders/checkout/quote')
    .set({ Authorization: `Bearer ${token}` })
    .send({ couponCode: coupon.code })
    .expect(200)
  assert.equal(quote.body.subtotal, 1900)
  assert.equal(quote.body.discount, 700)
  assert.equal(quote.body.total, 1200)
})

test('coupon schema rejects invalid percentage values and date ranges', async () => {
  const invalidPercentage = new Coupon(couponFixture({
    type: 'percent',
    value: 101,
  }))
  const percentageError = await invalidPercentage.validate().catch((error) => error)
  assert.ok(percentageError.errors.value)

  const invalidDateRange = new Coupon(couponFixture({
    startsAt: new Date(Date.now() + 60_000),
    expiresAt: new Date(Date.now() + 30_000),
  }))
  const dateError = await invalidDateRange.validate().catch((error) => error)
  assert.ok(dateError.errors.expiresAt)
})

test('cancelling a COD order restores inventory and releases consumed coupon usage', async () => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 500, stock: 5 })
  await createCart(user._id, product, 2)
  const coupon = await Coupon.create(couponFixture({
    code: `CANCEL${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 75,
    usageLimit: 2,
  }))
  const auth = { Authorization: `Bearer ${token}` }
  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'cod',
      couponCode: coupon.code,
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const orderId = checkout.body.order.id
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 1)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Product.findById(product._id)).soldCount, 2)

  const cancellation = await request(app)
    .post(`/api/orders/${orderId}/cancel`)
    .set(auth)
    .expect(200)
  assert.equal(cancellation.body.order.status, 'cancelled')

  const cancelledOrder = await Order.findById(orderId)
  assert.equal(cancelledOrder.couponConsumed, false)
  assert.equal(cancelledOrder.inventoryCommitted, false)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 0)
  const restoredProduct = await Product.findById(product._id)
  assert.equal(restoredProduct.stock, 5)
  assert.equal(restoredProduct.soldCount, 0)
})

test('cancelling a paid online order refunds and restores inventory and coupon usage', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 600, stock: 3 })
  await Product.updateOne({ _id: product._id }, { $set: { soldCount: 2 } })
  const coupon = await Coupon.create(couponFixture({
    code: `REFUND${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 50,
    usedCount: 1,
  }))
  const paymentId = `pay_${uniqueSuffix()}`
  const refundId = `rfnd_${uniqueSuffix()}`
  const total = 1150
  const order = await Order.create({
    orderNumber: `SE-REFUND-${uniqueSuffix()}`,
    user: user._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 2,
      unitPrice: 600,
    }],
    shippingAddress: shippingAddress(user.name),
    subtotal: 1200,
    shippingCost: 0,
    discount: 50,
    total,
    paymentMethod: 'razorpay',
    paymentStatus: 'paid',
    status: 'confirmed',
    paymentId,
    coupon: coupon._id,
    couponConsumed: true,
    inventoryCommitted: true,
    statusHistory: [{ status: 'confirmed', note: 'Payment received' }],
  })

  let refundCalls = 0
  t.mock.method(RazorpayApi.prototype, 'post', async function post(params) {
    assert.equal(params.url, `/payments/${paymentId}/refund`)
    assert.equal(params.data.amount, total * 100)
    refundCalls += 1
    return {
      id: refundId,
      payment_id: paymentId,
      amount: total * 100,
      status: 'processed',
    }
  })

  const auth = { Authorization: `Bearer ${token}` }
  const cancellation = await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set(auth)
    .expect(200)
  assert.equal(cancellation.body.order.status, 'cancelled')
  assert.equal(cancellation.body.order.paymentStatus, 'refunded')
  assert.equal(refundCalls, 1)

  const refundedOrder = await Order.findById(order._id)
  assert.equal(refundedOrder.refundStatus, 'processed')
  assert.equal(refundedOrder.refundId, refundId)
  assert.equal(refundedOrder.couponConsumed, false)
  assert.equal(refundedOrder.inventoryCommitted, false)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 0)
  const restoredProduct = await Product.findById(product._id)
  assert.equal(restoredProduct.stock, 5)
  assert.equal(restoredProduct.soldCount, 0)

  await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set(auth)
    .expect(200)
  assert.equal(refundCalls, 1)
})

test('expired Razorpay reservations release inventory and coupon usage', async () => {
  const { user } = await createUser()
  const initialStock = 5
  const reservedQuantity = 2
  const { product } = await createShopProduct({ price: 500, stock: initialStock })
  const reservation = await Product.updateOne(
    { _id: product._id, stock: { $gte: reservedQuantity } },
    { $inc: { stock: -reservedQuantity } },
  )
  assert.equal(reservation.modifiedCount, 1)
  assert.equal((await Product.findById(product._id)).stock, initialStock - reservedQuantity)

  const coupon = await Coupon.create(couponFixture({
    code: `EXPIRE${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 25,
    usedCount: 1,
  }))
  const order = await Order.create({
    orderNumber: `SE-EXPIRED-${uniqueSuffix()}`,
    user: user._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: reservedQuantity,
      unitPrice: 500,
    }],
    shippingAddress: shippingAddress(user.name),
    subtotal: 1000,
    shippingCost: 0,
    discount: 25,
    total: 975,
    paymentMethod: 'razorpay',
    paymentStatus: 'pending',
    status: 'pending',
    gatewayOrderId: `order_${uniqueSuffix()}`,
    coupon: coupon._id,
    couponReserved: true,
    inventoryReserved: true,
    reservationExpiresAt: new Date(Date.now() - 1000),
    statusHistory: [{ status: 'pending', note: 'Order placed' }],
  })

  const { releaseExpiredReservations } = await import('../controllers/checkoutController.js')
  await releaseExpiredReservations()

  const releasedOrder = await Order.findById(order._id)
  assert.equal(releasedOrder.paymentStatus, 'failed')
  assert.equal(releasedOrder.status, 'cancelled')
  assert.equal(releasedOrder.inventoryReserved, false)
  assert.equal(releasedOrder.couponReserved, false)
  assert.equal((await Product.findById(product._id)).stock, initialStock)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 0)
})

test('Razorpay checkout verifies signatures, captures authorized payments and is idempotent', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 800, stock: 5 })
  await createCart(user._id, product, 2)
  const gatewayOrderId = `order_${uniqueSuffix()}`
  const paymentId = `pay_${uniqueSuffix()}`
  let paymentStatus = 'authorized'
  let captureCount = 0
  let paymentFetchCount = 0

  mockRazorpay(t, {
    async createOrder(details) {
      return { id: gatewayOrderId, amount: details.amount, currency: details.currency }
    },
    async fetchPayment(id) {
      paymentFetchCount += 1
      assert.equal(id, paymentId)
      return {
        id: paymentId,
        order_id: gatewayOrderId,
        amount: 160000,
        currency: 'INR',
        status: paymentStatus,
      }
    },
    async capturePayment(params) {
      captureCount += 1
      assert.equal(params.url, `/payments/${paymentId}/capture`)
      paymentStatus = 'captured'
      return {
        id: paymentId,
        order_id: gatewayOrderId,
        amount: params.data.amount,
        currency: params.data.currency,
        status: paymentStatus,
      }
    },
  })

  const auth = { Authorization: `Bearer ${token}` }
  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'razorpay',
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const orderId = checkout.body.order.id
  assert.equal(checkout.body.gateway.orderId, gatewayOrderId)
  assert.equal(checkout.body.gateway.amount, 160000)
  assert.equal((await Product.findById(product._id)).stock, 3)

  const verification = {
    razorpay_order_id: gatewayOrderId,
    razorpay_payment_id: paymentId,
    razorpay_signature: paymentSignature(gatewayOrderId, paymentId),
  }
  await request(app)
    .post('/api/orders/checkout/verify-payment')
    .set(auth)
    .send({ ...verification, razorpay_signature: '0'.repeat(64) })
    .expect(400)
  assert.equal(paymentFetchCount, 0)

  const verified = await request(app)
    .post('/api/orders/checkout/verify-payment')
    .set(auth)
    .send(verification)
    .expect(200)
  assert.equal(verified.body.order.paymentStatus, 'paid')
  assert.equal(captureCount, 1)

  const savedOrder = await Order.findById(orderId)
  assert.equal(savedOrder.status, 'confirmed')
  assert.equal(savedOrder.inventoryReserved, false)
  assert.equal(savedOrder.inventoryCommitted, true)
  assert.equal(savedOrder.paymentId, paymentId)
  assert.equal(savedOrder.statusHistory.at(-1).status, 'confirmed')
  const committedProduct = await Product.findById(product._id)
  assert.equal(committedProduct.stock, 3)
  assert.equal(committedProduct.soldCount, 2)
  assert.equal((await Cart.findOne({ user: user._id })).items.length, 0)

  const replay = await request(app)
    .post('/api/orders/checkout/verify-payment')
    .set(auth)
    .send(verification)
    .expect(200)
  assert.equal(replay.body.alreadyVerified, true)
  assert.equal(captureCount, 1)
  assert.equal((await Product.findById(product._id)).soldCount, 2)
})

test('Razorpay payment detail mismatch leaves checkout reservations unchanged', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 800, stock: 5 })
  await createCart(user._id, product, 2)
  const gatewayOrderId = `order_${uniqueSuffix()}`
  const paymentId = `pay_${uniqueSuffix()}`

  mockRazorpay(t, {
    async createOrder(details) {
      return { id: gatewayOrderId, amount: details.amount, currency: details.currency }
    },
    async fetchPayment() {
      return {
        id: paymentId,
        order_id: gatewayOrderId,
        amount: 159999,
        currency: 'INR',
        status: 'captured',
      }
    },
    async capturePayment() {
      assert.fail('A payment detail mismatch must not be captured')
    },
  })

  const auth = { Authorization: `Bearer ${token}` }
  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'razorpay',
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const orderId = checkout.body.order.id

  const verification = await request(app)
    .post('/api/orders/checkout/verify-payment')
    .set(auth)
    .send({
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: paymentSignature(gatewayOrderId, paymentId),
    })
    .expect(400)
  assert.match(verification.body.message, /payment details do not match/i)

  const unchangedOrder = await Order.findById(orderId)
  assert.equal(unchangedOrder.paymentStatus, 'pending')
  assert.equal(unchangedOrder.status, 'pending')
  assert.equal(unchangedOrder.inventoryReserved, true)
  assert.equal(unchangedOrder.inventoryCommitted, false)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Product.findById(product._id)).soldCount, 0)
  assert.equal((await Cart.findOne({ user: user._id })).items[0].quantity, 2)
})

test('Razorpay capture failure leaves checkout reservations unchanged', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 800, stock: 5 })
  await createCart(user._id, product, 2)
  const gatewayOrderId = `order_${uniqueSuffix()}`
  const paymentId = `pay_${uniqueSuffix()}`

  mockRazorpay(t, {
    async createOrder(details) {
      return { id: gatewayOrderId, amount: details.amount, currency: details.currency }
    },
    async fetchPayment() {
      return {
        id: paymentId,
        order_id: gatewayOrderId,
        amount: 160000,
        currency: 'INR',
        status: 'authorized',
      }
    },
    async capturePayment() {
      throw new Error('simulated capture failure')
    },
  })

  const auth = { Authorization: `Bearer ${token}` }
  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'razorpay',
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const orderId = checkout.body.order.id

  const verification = await request(app)
    .post('/api/orders/checkout/verify-payment')
    .set(auth)
    .send({
      razorpay_order_id: gatewayOrderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: paymentSignature(gatewayOrderId, paymentId),
    })
    .expect(502)
  assert.match(verification.body.message, /provider could not confirm your payment/i)

  const unchangedOrder = await Order.findById(orderId)
  assert.equal(unchangedOrder.paymentStatus, 'pending')
  assert.equal(unchangedOrder.status, 'pending')
  assert.equal(unchangedOrder.inventoryReserved, true)
  assert.equal(unchangedOrder.inventoryCommitted, false)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Product.findById(product._id)).soldCount, 0)
  assert.equal((await Cart.findOne({ user: user._id })).items[0].quantity, 2)
})

test('failed Razorpay payment releases reserved inventory and coupon usage', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 600, stock: 4 })
  await createCart(user._id, product, 2)
  const coupon = await Coupon.create(couponFixture({
    code: `PAYFAIL${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 50,
    usageLimit: 2,
  }))
  const gatewayOrderId = `order_${uniqueSuffix()}`
  const paymentId = `pay_${uniqueSuffix()}`

  mockRazorpay(t, {
    async createOrder(details) {
      return { id: gatewayOrderId, amount: details.amount, currency: details.currency }
    },
    async fetchPayment(id) {
      assert.equal(id, paymentId)
      return { order_id: gatewayOrderId, status: 'failed' }
    },
    async capturePayment() {
      assert.fail('Failed-payment flow must not capture a payment')
    },
  })

  const auth = { Authorization: `Bearer ${token}` }
  const checkout = await request(app)
    .post('/api/orders/checkout')
    .set(auth)
    .send({
      paymentMethod: 'razorpay',
      couponCode: coupon.code,
      shippingAddress: shippingAddress(user.name),
    })
    .expect(201)
  const orderId = checkout.body.order.id
  assert.equal((await Product.findById(product._id)).stock, 2)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 1)

  const failure = await request(app)
    .post('/api/orders/checkout/payment-failed')
    .set(auth)
    .send({ orderId, razorpayPaymentId: paymentId })
    .expect(200)
  assert.equal(failure.body.order.paymentStatus, 'failed')
  assert.equal(failure.body.order.status, 'cancelled')

  const releasedOrder = await Order.findById(orderId)
  assert.equal(releasedOrder.inventoryReserved, false)
  assert.equal(releasedOrder.couponReserved, false)
  assert.equal((await Product.findById(product._id)).stock, 4)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 0)
})

test('Razorpay order creation failure does not reserve inventory or create an order', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 500, stock: 3 })
  await createCart(user._id, product, 2)
  let loggedProviderError = false

  t.mock.method(console, 'error', (message) => {
    if (message === 'Razorpay order creation failed') loggedProviderError = true
  })
  t.mock.method(RazorpayApi.prototype, 'post', async () => {
    throw new Error('simulated provider unavailable')
  })

  await request(app)
    .post('/api/orders/checkout')
    .set({ Authorization: `Bearer ${token}` })
    .send({
      paymentMethod: 'razorpay',
      shippingAddress: shippingAddress(user.name),
    })
    .expect(502)

  assert.equal(loggedProviderError, true)
  assert.equal(await Order.countDocuments({ user: user._id }), 0)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Cart.findOne({ user: user._id })).items[0].quantity, 2)
})

test('Razorpay refund-provider failure preserves paid order inventory and coupon usage', async (t) => {
  const { user, token } = await createUser()
  const { product } = await createShopProduct({ price: 600, stock: 3 })
  await Product.updateOne({ _id: product._id }, { $set: { soldCount: 2 } })
  const coupon = await Coupon.create(couponFixture({
    code: `REFUNDFAIL${uniqueSuffix()}`.toUpperCase(),
    type: 'fixed',
    value: 50,
    usedCount: 1,
  }))
  const paymentId = `pay_${uniqueSuffix()}`
  const total = 1150
  const order = await Order.create({
    orderNumber: `SE-REFUND-FAIL-${uniqueSuffix()}`,
    user: user._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 2,
      unitPrice: 600,
    }],
    shippingAddress: shippingAddress(user.name),
    subtotal: 1200,
    shippingCost: 0,
    discount: 50,
    total,
    paymentMethod: 'razorpay',
    paymentStatus: 'paid',
    status: 'confirmed',
    paymentId,
    coupon: coupon._id,
    couponConsumed: true,
    inventoryCommitted: true,
    statusHistory: [{ status: 'confirmed', note: 'Payment received' }],
  })

  let refundCalls = 0
  t.mock.method(RazorpayApi.prototype, 'post', async function post(params) {
    assert.equal(params.url, `/payments/${paymentId}/refund`)
    assert.equal(params.data.amount, total * 100)
    refundCalls += 1
    throw new Error('simulated refund-provider failure')
  })

  const failure = await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set({ Authorization: `Bearer ${token}` })
    .expect(502)
  assert.match(failure.body.message, /could not confirm the refund request/i)
  assert.equal(refundCalls, 1)

  const unchangedOrder = await Order.findById(order._id)
  assert.equal(unchangedOrder.status, 'confirmed')
  assert.equal(unchangedOrder.paymentStatus, 'paid')
  assert.equal(unchangedOrder.refundStatus, 'pending')
  assert.ok(unchangedOrder.refundRequestedAt)
  assert.equal(unchangedOrder.inventoryCommitted, true)
  assert.equal(unchangedOrder.couponConsumed, true)
  assert.equal((await Product.findById(product._id)).stock, 3)
  assert.equal((await Product.findById(product._id)).soldCount, 2)
  assert.equal((await Coupon.findById(coupon._id)).usedCount, 1)
})
