import Wishlist from '../models/Wishlist.js'
import assert from 'node:assert/strict'
import test, { before, after } from 'node:test'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import User from '../models/User.js'
import Category from '../models/Category.js'
import Product from '../models/Product.js'
import Cart from '../models/Cart.js'
import Order from '../models/Order.js'
import Review from '../models/Review.js'

let mongoServer
let app

before(async () => {
  mongoServer = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger',
    },
  })

  process.env.NODE_ENV = 'test'
  process.env.MONGODB_URI = mongoServer.getUri()
  process.env.JWT_SECRET = 'integration-test-secret-at-least-32-characters'
  process.env.CLIENT_URL = 'http://localhost:5173'
  process.env.API_PUBLIC_URL = 'http://localhost:5000'

  const appModule = await import('../app.js')
  app = appModule.default

  await mongoose.connect(mongoServer.getUri())
})

after(async () => {
  await mongoose.disconnect()

  if (mongoServer) {
    await mongoServer.stop()
  }
})
test('authentication HTTP integration flow', async (t) => {
  const agent = request.agent(app)

  const userDetails = {
    name: 'Integration Customer',
    email: 'integration@example.com',
    password: 'SecurePass123!',
  }

  await t.test('registers a customer and sets an HTTP-only cookie', async () => {
    const response = await agent
      .post('/api/auth/register')
      .send(userDetails)

    assert.equal(response.status, 201)
    assert.equal(response.body.user.email, userDetails.email)
    assert.equal(response.body.user.role, 'customer')
    assert.equal(response.body.user.password, undefined)

    const cookie = response.headers['set-cookie']?.[0]

    assert.ok(cookie)
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Lax/i)
  })

  await t.test('rejects duplicate registration', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send(userDetails)

    assert.equal(response.status, 409)
  })

  await t.test('allows the authenticated user to access their profile', async () => {
    const response = await agent.get('/api/auth/me')

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, userDetails.email)
  })

  await t.test('allows valid bearer-token authentication', async () => {
    const userId = (
      await agent.get('/api/auth/me')
    ).body.user.id

    const token = jwt.sign(
      { sub: userId },
      process.env.JWT_SECRET,
      {
        algorithm: 'HS256',
        expiresIn: '7d',
      },
    )

    const response = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`)

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, userDetails.email)
  })
    await t.test('rejects an expired JWT bearer token', async () => {
  const userId = (
    await agent.get('/api/auth/me')
  ).body.user.id

  const expiredToken = jwt.sign(
    { sub: userId },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: -10,
    },
  )

  const response = await request(app)
    .get('/api/auth/me')
    .set('Authorization', `Bearer ${expiredToken}`)

  assert.equal(response.status, 401)
  assert.equal(
    response.body.message,
    'Invalid or expired authentication token',
  )
    })
    await t.test('rejects authentication for an inactive user', async () => {
  const userId = (
    await agent.get('/api/auth/me')
  ).body.user.id

  const validToken = jwt.sign(
    { sub: userId },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: '7d',
    },
  )

  await User.findByIdAndUpdate(userId, { isActive: false })

  try {
    const response = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${validToken}`)

    assert.equal(response.status, 401)
    assert.equal(
      response.body.message,
      'Invalid or expired authentication token',
    )
  } finally {
    // Restore account so the remaining login tests can run.
    await User.findByIdAndUpdate(userId, { isActive: true })
  }
})
    await t.test('rejects an invalid JWT bearer token', async () => {
  const response = await request(app)
    .get('/api/auth/me')
    .set('Authorization', 'Bearer invalid.jwt.token')

  assert.equal(response.status, 401)
  assert.equal(
    response.body.message,
    'Invalid or expired authentication token',
  )
})

  await t.test('prevents customers from accessing the admin dashboard', async () => {
    const response = await agent.get('/api/admin/dashboard')

    assert.equal(response.status, 403)
  })
    await t.test('allows admins to access the admin dashboard', async () => {
  const admin = await User.create({
    name: 'Integration Admin',
    email: 'admin@example.com',
    password: 'SecurePass123!',
    role: 'admin',
  })

  const adminToken = jwt.sign(
    { sub: admin._id.toString() },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: '7d',
    },
  )

  const response = await request(app)
    .get('/api/admin/dashboard')
    .set('Authorization', `Bearer ${adminToken}`)

  assert.equal(response.status, 200)
  assert.ok(response.body.metrics)
  assert.equal(response.body.metrics.customers, 1)
  assert.equal(response.body.metrics.products, 0)
  assert.equal(response.body.metrics.orders, 0)
  assert.equal(response.body.metrics.categories, 0)
  assert.equal(response.body.metrics.reviewsPending, 0)
  assert.ok(Array.isArray(response.body.monthlyRevenue))
  assert.ok(Array.isArray(response.body.recentOrders))
  assert.ok(Array.isArray(response.body.lowStock))
})

  await t.test('rejects invalid login credentials', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .send({
        email: userDetails.email,
        password: 'WrongPassword123!',
      })

    assert.equal(response.status, 401)
  })

  await t.test('logs out and rejects subsequent protected requests', async () => {
    const logoutResponse = await agent.post('/api/auth/logout')

    assert.equal(logoutResponse.status, 204)

    const profileResponse = await agent.get('/api/auth/me')

    assert.equal(profileResponse.status, 401)
  })

  await t.test('allows the user to log in again', async () => {
    const response = await agent
      .post('/api/auth/login')
      .send({
        email: userDetails.email,
        password: userDetails.password,
      })

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, userDetails.email)

    const profileResponse = await agent.get('/api/auth/me')

    assert.equal(profileResponse.status, 200)
  })
})

test('COD checkout creates an order and commits inventory', async () => {
  const user = await User.create({
    name: 'Checkout Customer',
    email: 'checkout@example.com',
    password: 'SecurePass123!',
  })

  const token = jwt.sign(
    { sub: user._id.toString() },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: '7d',
    },
  )

  const category = await Category.create({
    name: 'Integration Electronics',
    slug: 'integration-electronics',
    isActive: true,
  })

  const product = await Product.create({
    name: 'Integration Test Headphones',
    slug: 'integration-test-headphones',
    description: 'Product created for checkout integration testing.',
    images: [{ url: 'https://example.com/headphones.jpg' }],
    price: 100,
    category: category._id,
    stock: 10,
    soldCount: 0,
    status: 'active',
  })

  const authRequest = request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)

  const cartResponse = await authRequest.send({
    productId: product._id.toString(),
    quantity: 2,
  })

  assert.equal(cartResponse.status, 200)

  const checkoutResponse = await request(app)
    .post('/api/orders/checkout')
    .set('Authorization', `Bearer ${token}`)
    .send({
      paymentMethod: 'cod',
      shippingAddress: {
        fullName: 'Checkout Customer',
        phone: '9876543210',
        street: '123 Test Street',
        apartment: '',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500001',
        country: 'India',
      },
    })

  assert.equal(checkoutResponse.status, 201)
  assert.ok(checkoutResponse.body.order.id)

  const savedOrder = await Order.findById(
    checkoutResponse.body.order.id,
  )

  assert.ok(savedOrder)
  assert.equal(savedOrder.user.toString(), user._id.toString())
  assert.equal(savedOrder.paymentMethod, 'cod')
  assert.equal(savedOrder.paymentStatus, 'pending')
  assert.equal(savedOrder.status, 'confirmed')
  assert.equal(savedOrder.inventoryCommitted, true)
  assert.equal(savedOrder.inventoryReserved, false)
  assert.equal(savedOrder.items.length, 1)
  assert.equal(savedOrder.items[0].quantity, 2)

  const updatedProduct = await Product.findById(product._id)

  assert.equal(updatedProduct.stock, 8)
  assert.equal(updatedProduct.soldCount, 2)

  const savedCart = await Cart.findOne({ user: user._id })

  assert.ok(savedCart)
  assert.equal(savedCart.items.length, 0)
})

test('rejects COD checkout when inventory is insufficient', async () => {
  const user = await User.create({
    name: 'Stock Test Customer',
    email: 'stock-test@example.com',
    password: 'SecurePass123!',
  })

  const token = jwt.sign(
    { sub: user._id.toString() },
    process.env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: '7d',
    },
  )

  const category = await Category.create({
    name: 'Stock Test Category',
    slug: 'stock-test-category',
  })

  const product = await Product.create({
    name: 'Stock Test Product',
    slug: 'stock-test-product',
    description: 'Product for insufficient inventory testing.',
    images: [{ url: 'https://example.com/stock-test.jpg' }],
    price: 100,
    category: category._id,
    stock: 5,
    status: 'active',
  })

  const cartResponse = await request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({
      productId: product._id.toString(),
      quantity: 5,
    })

  assert.equal(cartResponse.status, 200)

  // Simulate stock being reduced after the item entered the cart.
  await Product.updateOne(
    { _id: product._id },
    { $set: { stock: 2 } },
  )

  const checkoutResponse = await request(app)
    .post('/api/orders/checkout')
    .set('Authorization', `Bearer ${token}`)
    .send({
      paymentMethod: 'cod',
      shippingAddress: {
        fullName: 'Stock Test Customer',
        phone: '9876543210',
        street: '123 Test Street',
        apartment: '',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500001',
        country: 'India',
      },
    })

  assert.equal(checkoutResponse.status, 409)

  const savedOrder = await Order.findOne({ user: user._id })
  assert.equal(savedOrder, null)

  const updatedProduct = await Product.findById(product._id)
  assert.equal(updatedProduct.stock, 2)
  assert.equal(updatedProduct.soldCount, 0)

  const savedCart = await Cart.findOne({ user: user._id })
  assert.equal(savedCart.items.length, 1)
  assert.equal(savedCart.items[0].quantity, 5)
})
test('prevents customers from accessing another customer order', async () => {
  const customerA = await User.create({
    name: 'Customer A',
    email: 'customer-a@example.com',
    password: 'SecurePass123!',
  })

  const customerB = await User.create({
    name: 'Customer B',
    email: 'customer-b@example.com',
    password: 'SecurePass123!',
  })

  const customerAToken = jwt.sign(
    { sub: customerA._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '7d' },
  )

  const category = await Category.create({
    name: 'Ownership Test Category',
    slug: 'ownership-test-category',
  })

  const product = await Product.create({
    name: 'Ownership Test Product',
    slug: 'ownership-test-product',
    description: 'Product for order ownership testing.',
    images: [{ url: 'https://example.com/ownership-test.jpg' }],
    price: 100,
    category: category._id,
    stock: 10,
    status: 'active',
  })

  const order = await Order.create({
    orderNumber: 'SE-OWNERSHIP-TEST',
    user: customerB._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 1,
      unitPrice: 100,
    }],
    shippingAddress: {
      fullName: 'Customer B',
      phone: '9876543210',
      street: '123 Test Street',
      apartment: '',
      city: 'Hyderabad',
      state: 'Telangana',
      postalCode: '500001',
      country: 'India',
    },
    subtotal: 100,
    shippingCost: 99,
    total: 199,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    status: 'confirmed',
  })

  const getOrderResponse = await request(app)
    .get(`/api/orders/${order._id}`)
    .set('Authorization', `Bearer ${customerAToken}`)

  assert.equal(getOrderResponse.status, 404)

  const cancelOrderResponse = await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set('Authorization', `Bearer ${customerAToken}`)

  assert.equal(cancelOrderResponse.status, 404)

  const unchangedOrder = await Order.findById(order._id)

  assert.equal(unchangedOrder.status, 'confirmed')
  assert.equal(unchangedOrder.user.toString(), customerB._id.toString())
})
test('cancelling a COD order restores product inventory', async () => {
  const user = await User.create({
    name: 'Cancellation Customer',
    email: 'cancellation@example.com',
    password: 'SecurePass123!',
  })

  const token = jwt.sign(
    { sub: user._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '7d' },
  )

  const category = await Category.create({
    name: 'Cancellation Test Category',
    slug: 'cancellation-test-category',
  })

  const product = await Product.create({
    name: 'Cancellation Test Product',
    slug: 'cancellation-test-product',
    description: 'Product for cancellation integration testing.',
    images: [{ url: 'https://example.com/cancellation-test.jpg' }],
    price: 100,
    category: category._id,
    stock: 10,
    soldCount: 0,
    status: 'active',
  })

  const cartResponse = await request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({
      productId: product._id.toString(),
      quantity: 2,
    })

  assert.equal(cartResponse.status, 200)

  const checkoutResponse = await request(app)
    .post('/api/orders/checkout')
    .set('Authorization', `Bearer ${token}`)
    .send({
      paymentMethod: 'cod',
      shippingAddress: {
        fullName: 'Cancellation Customer',
        phone: '9876543210',
        street: '123 Test Street',
        apartment: '',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500001',
        country: 'India',
      },
    })

  assert.equal(checkoutResponse.status, 201)

  const orderId = checkoutResponse.body.order.id

  const productAfterCheckout = await Product.findById(product._id)

  assert.equal(productAfterCheckout.stock, 8)
  assert.equal(productAfterCheckout.soldCount, 2)

  const cancelResponse = await request(app)
    .post(`/api/orders/${orderId}/cancel`)
    .set('Authorization', `Bearer ${token}`)

  assert.equal(cancelResponse.status, 200)
  assert.equal(cancelResponse.body.order.status, 'cancelled')

  const cancelledOrder = await Order.findById(orderId)

  assert.equal(cancelledOrder.status, 'cancelled')
  assert.equal(cancelledOrder.inventoryCommitted, false)
  assert.ok(
    cancelledOrder.statusHistory.some(
      (entry) => entry.status === 'cancelled',
    ),
  )

  const restoredProduct = await Product.findById(product._id)

  assert.equal(restoredProduct.stock, 10)
  assert.equal(restoredProduct.soldCount, 0)
})

test('order history returns only the authenticated customer orders with pagination', async () => {
  const customerA = await User.create({
    name: 'History Customer A',
    email: 'history-customer-a@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const customerB = await User.create({
    name: 'History Customer B',
    email: 'history-customer-b@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const product = await Product.create({
    name: 'History Test Product',
    slug: 'history-test-product',
    description: 'Product for order history integration testing.',
    images: [{ url: 'https://example.com/history-product.jpg' }],
    price: 100,
    category: (await Category.create({
      name: 'History Test Category',
      slug: 'history-test-category',
    }))._id,
    stock: 10,
    status: 'active',
  })

  const orders = []

  for (let index = 1; index <= 3; index += 1) {
    const order = await Order.create({
      orderNumber: `SE-HISTORY-A-${index}`,
      user: customerA._id,
      items: [{
        product: product._id,
        name: product.name,
        image: product.images[0].url,
        quantity: index,
        unitPrice: 100,
      }],
      shippingAddress: {
        fullName: 'History Customer A',
        phone: '9876543210',
        street: '123 Test Street',
        apartment: '',
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500001',
        country: 'India',
      },
      subtotal: index * 100,
      shippingCost: 99,
      total: index * 100 + 99,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      status: 'confirmed',
    })

    orders.push(order)
  }

  await Order.create({
    orderNumber: 'SE-HISTORY-B-1',
    user: customerB._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 1,
      unitPrice: 100,
    }],
    shippingAddress: {
      fullName: 'History Customer B',
      phone: '9876543210',
      street: '456 Test Street',
      apartment: '',
      city: 'Hyderabad',
      state: 'Telangana',
      postalCode: '500002',
      country: 'India',
    },
    subtotal: 100,
    shippingCost: 99,
    total: 199,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    status: 'confirmed',
  })

  const token = jwt.sign(
    { sub: customerA._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const response = await request(app)
    .get('/api/orders/my-orders?page=1&limit=2')
    .set('Authorization', `Bearer ${token}`)
    .expect(200)

  assert.equal(response.body.orders.length, 2)
  assert.equal(response.body.pagination.page, 1)
  assert.equal(response.body.pagination.limit, 2)
  assert.equal(response.body.pagination.total, 3)
  assert.equal(response.body.pagination.pages, 2)

  assert.deepEqual(
    response.body.orders.map((order) => order.orderNumber),
    [orders[2].orderNumber, orders[1].orderNumber],
  )

  for (const order of response.body.orders) {
    assert.equal(order.itemCount, order.previewItems.reduce(
      (count, item) => count + item.quantity,
      0,
    ))
  }

  const secondPage = await request(app)
    .get('/api/orders/my-orders?page=2&limit=2')
    .set('Authorization', `Bearer ${token}`)
    .expect(200)

  assert.equal(secondPage.body.orders.length, 1)
  assert.equal(secondPage.body.orders[0].orderNumber, orders[0].orderNumber)
  assert.equal(secondPage.body.pagination.pages, 2)

  const defaultPagination = await request(app)
    .get('/api/orders/my-orders')
    .set('Authorization', `Bearer ${token}`)
    .expect(200)

  assert.equal(defaultPagination.body.pagination.page, 1)
  assert.equal(defaultPagination.body.pagination.limit, 10)
  assert.equal(defaultPagination.body.pagination.total, 3)
})

test('order history rejects invalid pagination queries', async () => {
  const customer = await User.create({
    name: 'Invalid Pagination Customer',
    email: 'invalid-pagination@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const token = jwt.sign(
    { sub: customer._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const invalidQueries = [
    'page=0',
    'page=-1',
    'page=abc',
    'limit=0',
    'limit=51',
    'limit=abc',
    'unknown=value',
  ]

  for (const query of invalidQueries) {
    const response = await request(app)
      .get(`/api/orders/my-orders?${query}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(400)

    assert.equal(response.body.message, 'Invalid order-list query')
    assert.ok(Array.isArray(response.body.errors))
    assert.ok(response.body.errors.length > 0)
  }
})
test('order detail returns complete order data only to its owner', async () => {
  const customerA = await User.create({
    name: 'Detail Customer A',
    email: 'detail-customer-a@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const customerB = await User.create({
    name: 'Detail Customer B',
    email: 'detail-customer-b@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const category = await Category.create({
    name: 'Detail Test Category',
    slug: 'detail-test-category',
  })

  const product = await Product.create({
    name: 'Detail Test Product',
    slug: 'detail-test-product',
    description: 'Product for order detail integration testing.',
    images: [{ url: 'https://example.com/detail-product.jpg' }],
    price: 100,
    category: category._id,
    stock: 10,
    status: 'active',
  })

  const order = await Order.create({
    orderNumber: 'SE-DETAIL-TEST',
    user: customerA._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 2,
      unitPrice: 100,
    }],
    shippingAddress: {
      fullName: 'Detail Customer A',
      phone: '9876543210',
      street: '123 Test Street',
      apartment: '',
      city: 'Hyderabad',
      state: 'Telangana',
      postalCode: '500001',
      country: 'India',
    },
    subtotal: 200,
    shippingCost: 99,
    total: 299,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    status: 'confirmed',
  })

  const tokenA = jwt.sign(
    { sub: customerA._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const tokenB = jwt.sign(
    { sub: customerB._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const ownerResponse = await request(app)
    .get(`/api/orders/${order._id}`)
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200)

  assert.equal(ownerResponse.body.order.orderNumber, order.orderNumber)
  assert.equal(ownerResponse.body.order.items.length, 1)
  assert.equal(ownerResponse.body.order.items[0].quantity, 2)
  assert.equal(ownerResponse.body.order.items[0].lineTotal, 200)
  assert.equal(ownerResponse.body.order.total, 299)
  assert.equal(ownerResponse.body.order.shippingAddress.city, 'Hyderabad')

  const unauthorizedResponse = await request(app)
    .get(`/api/orders/${order._id}`)
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(404)

  assert.equal(unauthorizedResponse.body.message, 'Order not found.')
})
test('public product catalogue supports filtering, sorting, pagination and product details', async () => {
  const category = await Category.create({
    name: 'Catalogue Integration Category',
    slug: 'catalogue-integration-category',
    isActive: true,
  })

  const products = await Product.create([
    {
      name: 'Catalogue Budget Phone',
      slug: 'catalogue-budget-phone',
      description: 'Affordable smartphone for catalogue testing.',
      images: [{ url: 'https://example.com/budget.jpg' }],
      price: 10000,
      discountPrice: 8000,
      category: category._id,
      stock: 10,
      soldCount: 5,
      ratingsAverage: 4,
      ratingsCount: 10,
      status: 'active',
    },
    {
      name: 'Catalogue Premium Phone',
      slug: 'catalogue-premium-phone',
      description: 'Premium smartphone for catalogue testing.',
      images: [{ url: 'https://example.com/premium.jpg' }],
      price: 20000,
      category: category._id,
      stock: 5,
      soldCount: 20,
      ratingsAverage: 4.8,
      ratingsCount: 20,
      status: 'active',
    },
    {
      name: 'Catalogue Midrange Phone',
      slug: 'catalogue-midrange-phone',
      description: 'Midrange smartphone for catalogue testing.',
      images: [{ url: 'https://example.com/midrange.jpg' }],
      price: 15000,
      discountPrice: 12000,
      category: category._id,
      stock: 8,
      soldCount: 10,
      ratingsAverage: 4.5,
      ratingsCount: 15,
      status: 'active',
    },
    {
      name: 'Catalogue Draft Phone',
      slug: 'catalogue-draft-phone',
      description: 'Draft product must not be publicly visible.',
      images: [{ url: 'https://example.com/draft.jpg' }],
      price: 5000,
      category: category._id,
      stock: 5,
      status: 'draft',
    },
  ])

  // Public listing and default pagination.
  const listing = await request(app)
    .get('/api/products')
    .expect(200)

  assert.ok(Array.isArray(listing.body.products))
  assert.equal(listing.body.pagination.page, 1)
  assert.equal(listing.body.pagination.limit, 12)

  const visibleSlugs = listing.body.products.map((product) => product.slug)

  assert.ok(visibleSlugs.includes('catalogue-budget-phone'))
  assert.ok(visibleSlugs.includes('catalogue-premium-phone'))
  assert.ok(visibleSlugs.includes('catalogue-midrange-phone'))
  assert.ok(!visibleSlugs.includes('catalogue-draft-phone'))

  // Category filtering.
  const categoryFilter = await request(app)
    .get('/api/products')
    .query({ category: category.slug })
    .expect(200)

  assert.equal(categoryFilter.body.products.length, 3)
  assert.ok(
    categoryFilter.body.products.every(
      (product) => product.category.slug === category.slug,
    ),
  )

  // Effective selling price: discountPrice when available.
  const priceSort = await request(app)
  .get('/api/products')
  .query({
    category: category.slug,
    sort: 'price-asc',
    limit: 3,
  })
  .expect(200)

  assert.deepEqual(
    priceSort.body.products.map((product) => product.slug),
    [
      'catalogue-budget-phone',
      'catalogue-midrange-phone',
      'catalogue-premium-phone',
    ],
  )

  // Price range filtering.
  const priceFilter = await request(app)
    .get('/api/products')
    .query({ minPrice: 9000, maxPrice: 13000 })
    .expect(200)

 assert.deepEqual(
  priceFilter.body.products.map((product) => product.slug),
  ['catalogue-midrange-phone'],
)

  // Search by product name.
  const search = await request(app)
    .get('/api/products')
    .query({ search: 'Budget Phone' })
    .expect(200)

  assert.ok(
    search.body.products.some(
      (product) => product.slug === 'catalogue-budget-phone',
    ),
  )

  // Pagination.
  const firstPage = await request(app)
    .get('/api/products')
    .query({ category: category.slug, page: 1, limit: 2 })
    .expect(200)

  assert.equal(firstPage.body.products.length, 2)
  assert.equal(firstPage.body.pagination.total, 3)
  assert.equal(firstPage.body.pagination.totalPages, 2)

  const secondPage = await request(app)
    .get('/api/products')
    .query({ category: category.slug, page: 2, limit: 2 })
    .expect(200)

  assert.equal(secondPage.body.products.length, 1)

  const firstPageIds = firstPage.body.products.map((product) => product._id)
  const secondPageIds = secondPage.body.products.map((product) => product._id)

  assert.ok(!firstPageIds.some((id) => secondPageIds.includes(id)))

  // Product details by slug.
  const slugDetail = await request(app)
    .get('/api/products/catalogue-budget-phone')
    .expect(200)

  assert.equal(slugDetail.body.product.slug, 'catalogue-budget-phone')
  assert.equal(slugDetail.body.product.category.slug, category.slug)

  // Product details by MongoDB ID.
  const idDetail = await request(app)
    .get(`/api/products/${products[0]._id}`)
    .expect(200)

  assert.equal(idDetail.body.product._id, products[0]._id.toString())

  // Draft products must not be publicly accessible.
  await request(app)
    .get('/api/products/catalogue-draft-phone')
    .expect(404)

  // Invalid MongoDB ID is treated as a slug and returns 404.
  await request(app)
    .get('/api/products/not-a-valid-product')
    .expect(404)

  // Invalid query parameters.
  const invalidQuery = await request(app)
    .get('/api/products')
    .query({ minPrice: 20000, maxPrice: 10000 })
    .expect(400)

  assert.equal(
    invalidQuery.body.message,
    'Invalid product query parameters',
  )
  assert.ok(invalidQuery.body.errors.length > 0)
})

test('wishlist supports adding, retrieving, duplicate prevention and removal with user isolation', async () => {
  const customerA = await User.create({
    name: 'Wishlist Customer A',
    email: 'wishlist-customer-a@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const customerB = await User.create({
    name: 'Wishlist Customer B',
    email: 'wishlist-customer-b@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const category = await Category.create({
    name: 'Wishlist Test Category',
    slug: 'wishlist-test-category',
  })

  const product = await Product.create({
    name: 'Wishlist Test Product',
    slug: 'wishlist-test-product',
    description: 'Product for wishlist integration testing.',
    images: [{ url: 'https://example.com/wishlist.jpg' }],
    price: 500,
    category: category._id,
    stock: 10,
    status: 'active',
  })

  const inactiveProduct = await Product.create({
    name: 'Wishlist Inactive Product',
    slug: 'wishlist-inactive-product',
    description: 'Inactive product for wishlist testing.',
    images: [{ url: 'https://example.com/inactive.jpg' }],
    price: 300,
    category: category._id,
    stock: 5,
    status: 'draft',
  })

  const tokenA = jwt.sign(
    { sub: customerA._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const tokenB = jwt.sign(
    { sub: customerB._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  // Unauthenticated access must be rejected.
  await request(app)
    .get('/api/wishlist')
    .expect(401)

  // Initially, customer A has an empty wishlist.
  const initialWishlist = await request(app)
    .get('/api/wishlist')
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200)

  assert.equal(initialWishlist.body.items.length, 0)

  // Add a product.
  const addResponse = await request(app)
    .post('/api/wishlist')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ productId: product._id.toString() })
    .expect(200)

  assert.equal(addResponse.body.items.length, 1)
  assert.equal(
    addResponse.body.items[0].productId,
    product._id.toString(),
  )
  assert.equal(
    addResponse.body.items[0].product.name,
    product.name,
  )

  // Adding the same product again must not create a duplicate.
  const duplicateResponse = await request(app)
    .post('/api/wishlist')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ productId: product._id.toString() })
    .expect(200)

  assert.equal(duplicateResponse.body.items.length, 1)

  const savedWishlist = await Wishlist.findOne({ user: customerA._id })
  assert.equal(savedWishlist.items.length, 1)

  // Inactive products cannot be added.
  await request(app)
    .post('/api/wishlist')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ productId: inactiveProduct._id.toString() })
    .expect(404)

  // Customer B must not see customer A's wishlist.
  const customerBWishlist = await request(app)
    .get('/api/wishlist')
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(200)

  assert.equal(customerBWishlist.body.items.length, 0)

  // Customer B cannot remove customer A's saved product.
  const customerBRemoval = await request(app)
    .delete(`/api/wishlist/${product._id}`)
    .set('Authorization', `Bearer ${tokenB}`)
    .expect(200)

  assert.equal(customerBRemoval.body.items.length, 0)

  const customerAWishlist = await Wishlist.findOne({ user: customerA._id })
  assert.equal(customerAWishlist.items.length, 1)

  // Customer A removes their own product.
  const removalResponse = await request(app)
    .delete(`/api/wishlist/${product._id}`)
    .set('Authorization', `Bearer ${tokenA}`)
    .expect(200)

  assert.equal(removalResponse.body.items.length, 0)

  const finalWishlist = await Wishlist.findOne({ user: customerA._id })
  assert.equal(finalWishlist.items.length, 0)
})
test('cart supports adding, updating, removing and clearing items with stock and user isolation', async () => {
  const customerA = await User.create({
    name: 'Cart Customer A',
    email: 'cart-customer-a@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const customerB = await User.create({
    name: 'Cart Customer B',
    email: 'cart-customer-b@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const category = await Category.create({
    name: 'Cart Test Category',
    slug: 'cart-test-category',
  })

  const product = await Product.create({
    name: 'Cart Test Product',
    slug: 'cart-test-product',
    description: 'Product for cart integration testing.',
    images: [{ url: 'https://example.com/cart.jpg' }],
    price: 1000,
    discountPrice: 800,
    category: category._id,
    stock: 5,
    status: 'active',
  })

  const inactiveProduct = await Product.create({
    name: 'Cart Inactive Product',
    slug: 'cart-inactive-product',
    description: 'Inactive product for cart testing.',
    images: [{ url: 'https://example.com/cart-inactive.jpg' }],
    price: 500,
    category: category._id,
    stock: 5,
    status: 'draft',
  })

  const tokenA = jwt.sign(
    { sub: customerA._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const tokenB = jwt.sign(
    { sub: customerB._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const authA = { Authorization: `Bearer ${tokenA}` }
  const authB = { Authorization: `Bearer ${tokenB}` }

  // Unauthenticated requests are rejected.
  await request(app)
    .get('/api/cart')
    .expect(401)

  // Customer A starts with an empty cart.
  const initialCart = await request(app)
    .get('/api/cart')
    .set(authA)
    .expect(200)

  assert.equal(initialCart.body.items.length, 0)
  assert.equal(initialCart.body.itemCount, 0)
  assert.equal(initialCart.body.subtotal, 0)

  // Add two units.
  const firstAdd = await request(app)
    .post('/api/cart')
    .set(authA)
    .send({ productId: product._id.toString(), quantity: 2 })
    .expect(200)

  assert.equal(firstAdd.body.items.length, 1)
  assert.equal(firstAdd.body.items[0].quantity, 2)
  assert.equal(firstAdd.body.items[0].unitPrice, 800)
  assert.equal(firstAdd.body.items[0].lineTotal, 1600)
  assert.equal(firstAdd.body.subtotal, 1600)

  // Adding the same product increases its quantity.
  const secondAdd = await request(app)
    .post('/api/cart')
    .set(authA)
    .send({ productId: product._id.toString(), quantity: 1 })
    .expect(200)

  assert.equal(secondAdd.body.items.length, 1)
  assert.equal(secondAdd.body.items[0].quantity, 3)
  assert.equal(secondAdd.body.itemCount, 3)
  assert.equal(secondAdd.body.subtotal, 2400)

  // Adding more than available stock is rejected.
  await request(app)
    .post('/api/cart')
    .set(authA)
    .send({ productId: product._id.toString(), quantity: 3 })
    .expect(409)

  // Inactive products cannot be added.
  await request(app)
    .post('/api/cart')
    .set(authA)
    .send({ productId: inactiveProduct._id.toString(), quantity: 1 })
    .expect(404)

  // Update quantity.
  const updatedCart = await request(app)
    .put(`/api/cart/${product._id}`)
    .set(authA)
    .send({ quantity: 4 })
    .expect(200)

  assert.equal(updatedCart.body.items[0].quantity, 4)
  assert.equal(updatedCart.body.subtotal, 3200)

  // Updating beyond stock is rejected.
  await request(app)
    .put(`/api/cart/${product._id}`)
    .set(authA)
    .send({ quantity: 6 })
    .expect(409)

  // Updating a product that isn't in the cart is rejected.
  const otherProduct = await Product.create({
    name: 'Cart Other Product',
    slug: 'cart-other-product',
    description: 'Another cart testing product.',
    images: [{ url: 'https://example.com/cart-other.jpg' }],
    price: 500,
    category: category._id,
    stock: 5,
    status: 'active',
  })

  await request(app)
    .put(`/api/cart/${otherProduct._id}`)
    .set(authA)
    .send({ quantity: 1 })
    .expect(404)

  // Customer B cannot see Customer A's cart.
  const customerBCart = await request(app)
    .get('/api/cart')
    .set(authB)
    .expect(200)

  assert.equal(customerBCart.body.items.length, 0)

  // Customer B cannot remove Customer A's cart item.
  await request(app)
    .delete(`/api/cart/${product._id}`)
    .set(authB)
    .expect(200)

  const customerACart = await Cart.findOne({ user: customerA._id })
  assert.equal(customerACart.items.length, 1)
  assert.equal(customerACart.items[0].quantity, 4)

  // Customer A removes their product.
  const removedCart = await request(app)
    .delete(`/api/cart/${product._id}`)
    .set(authA)
    .expect(200)

  assert.equal(removedCart.body.items.length, 0)

  // Add again, then clear the entire cart.
  await request(app)
    .post('/api/cart')
    .set(authA)
    .send({ productId: product._id.toString(), quantity: 2 })
    .expect(200)

  await request(app)
    .delete('/api/cart')
    .set(authA)
    .expect(204)

  const finalCart = await request(app)
    .get('/api/cart')
    .set(authA)
    .expect(200)

  assert.equal(finalCart.body.items.length, 0)
  assert.equal(finalCart.body.itemCount, 0)
  assert.equal(finalCart.body.subtotal, 0)
})
test('review lifecycle requires a delivered purchase and supports creation, update and deletion', async () => {
  const customer = await User.create({
    name: 'Review Integration Customer',
    email: 'review-integration@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const category = await Category.create({
    name: 'Review Integration Category',
    slug: 'review-integration-category',
  })

  const product = await Product.create({
    name: 'Review Integration Product',
    slug: 'review-integration-product',
    description: 'Product for review integration testing.',
    images: [{ url: 'https://example.com/review.jpg' }],
    price: 1000,
    category: category._id,
    stock: 10,
    status: 'active',
  })

  const token = jwt.sign(
    { sub: customer._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const auth = { Authorization: `Bearer ${token}` }

  // Without a delivered purchase, the customer cannot review.
  const initialEligibility = await request(app)
    .get(`/api/reviews/${product._id}/eligibility`)
    .set(auth)
    .expect(200)

  assert.equal(initialEligibility.body.eligible, false)
  assert.equal(initialEligibility.body.canSubmit, false)

  await request(app)
    .post('/api/reviews')
    .set(auth)
    .send({
      productId: product._id.toString(),
      rating: 5,
      title: 'Excellent',
      comment: 'Great product.',
    })
    .expect(403)

  // Create a qualifying delivered COD order.
  await Order.create({
    orderNumber: 'SE-REVIEW-DELIVERED',
    user: customer._id,
    items: [{
      product: product._id,
      name: product.name,
      image: product.images[0].url,
      quantity: 1,
      unitPrice: 1000,
    }],
    shippingAddress: {
      fullName: 'Review Integration Customer',
      phone: '9876543210',
      street: '123 Test Street',
      apartment: '',
      city: 'Hyderabad',
      state: 'Telangana',
      postalCode: '500001',
      country: 'India',
    },
    subtotal: 1000,
    shippingCost: 0,
    total: 1000,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    status: 'delivered',
  })

  const eligibleResponse = await request(app)
    .get(`/api/reviews/${product._id}/eligibility`)
    .set(auth)
    .expect(200)

  assert.equal(eligibleResponse.body.eligible, true)
  assert.equal(eligibleResponse.body.canSubmit, true)

  // Create a review.
  const createdResponse = await request(app)
    .post('/api/reviews')
    .set(auth)
    .send({
      productId: product._id.toString(),
      rating: 5,
      title: 'Excellent product',
      comment: 'The product works exactly as expected.',
    })
    .expect(201)

  const reviewId = createdResponse.body.review.id

  assert.equal(createdResponse.body.review.rating, 5)
  assert.equal(createdResponse.body.review.status, 'pending')
  assert.equal(createdResponse.body.review.verifiedPurchase, true)

  // Duplicate submission must be rejected.
  await request(app)
    .post('/api/reviews')
    .set(auth)
    .send({
      productId: product._id.toString(),
      rating: 4,
      title: 'Duplicate',
      comment: 'Trying to submit another review.',
    })
    .expect(409)

  // Pending reviews must not appear publicly.
  const publicReviews = await request(app)
    .get(`/api/reviews/${product._id}`)
    .expect(200)

  assert.equal(publicReviews.body.reviews.length, 0)
  assert.equal(publicReviews.body.pagination.total, 0)

  // Update the customer's existing review.
  const updatedResponse = await request(app)
    .put(`/api/reviews/${reviewId}`)
    .set(auth)
    .send({
      rating: 4,
      title: 'Updated review',
      comment: 'Updated feedback after using the product.',
    })
    .expect(200)

  assert.equal(updatedResponse.body.review.rating, 4)
  assert.equal(updatedResponse.body.review.title, 'Updated review')
  assert.equal(updatedResponse.body.review.status, 'pending')

  const storedReview = await Review.findById(reviewId)
  assert.equal(storedReview.rating, 4)
  assert.equal(storedReview.status, 'pending')

  // Delete the review.
  const deletedResponse = await request(app)
    .delete(`/api/reviews/${reviewId}`)
    .set(auth)
    .expect(200)

  assert.equal(deletedResponse.body.message, 'Review deleted.')

  assert.equal(await Review.findById(reviewId), null)

  const finalEligibility = await request(app)
    .get(`/api/reviews/${product._id}/eligibility`)
    .set(auth)
    .expect(200)

  assert.equal(finalEligibility.body.eligible, true)
  assert.equal(finalEligibility.body.canSubmit, true)
  assert.equal(finalEligibility.body.review, null)
})

test('admin can approve and reject reviews while product rating aggregates stay accurate', async () => {
  const admin = await User.create({
    name: 'Review Admin',
    email: 'review-admin@example.com',
    password: 'StrongPass123!',
    role: 'admin',
  })

  const customer = await User.create({
    name: 'Review Customer',
    email: 'review-customer@example.com',
    password: 'StrongPass123!',
    role: 'customer',
  })

  const category = await Category.create({
    name: 'Admin Review Category',
    slug: 'admin-review-category',
  })

  const product = await Product.create({
    name: 'Admin Review Product',
    slug: 'admin-review-product',
    description: 'Product for admin review testing.',
    images: [{ url: 'https://example.com/admin-review.jpg' }],
    price: 1000,
    category: category._id,
    stock: 10,
    status: 'active',
  })

  const adminToken = jwt.sign(
    { sub: admin._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const customerToken = jwt.sign(
    { sub: customer._id.toString() },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' },
  )

  const adminAuth = { Authorization: `Bearer ${adminToken}` }
  const customerAuth = { Authorization: `Bearer ${customerToken}` }

  const review = await Review.create({
    product: product._id,
    user: customer._id,
    rating: 5,
    title: 'Excellent product',
    comment: 'Works perfectly.',
    verifiedPurchase: true,
    status: 'pending',
  })

  // Customers cannot access the admin review list.
  await request(app)
    .get('/api/admin/reviews')
    .set(customerAuth)
    .expect(403)

  // Admin can list pending reviews.
  const pendingList = await request(app)
    .get('/api/admin/reviews')
    .query({ status: 'pending' })
    .set(adminAuth)
    .expect(200)

  assert.ok(
    pendingList.body.reviews.some(
      (item) => item._id === review._id.toString(),
    ),
  )

  // Approve the review.
  const approval = await request(app)
    .put(`/api/admin/reviews/${review._id}/status`)
    .set(adminAuth)
    .send({ status: 'approved' })
    .expect(200)

  assert.equal(approval.body.review.status, 'approved')

  let updatedProduct = await Product.findById(product._id)
  assert.equal(updatedProduct.ratingsAverage, 5)
  assert.equal(updatedProduct.ratingsCount, 1)

  // Reapplying the same status should leave aggregates unchanged.
  await request(app)
    .put(`/api/admin/reviews/${review._id}/status`)
    .set(adminAuth)
    .send({ status: 'approved' })
    .expect(200)

  updatedProduct = await Product.findById(product._id)
  assert.equal(updatedProduct.ratingsAverage, 5)
  assert.equal(updatedProduct.ratingsCount, 1)

  // Rejection removes the review from the approved aggregate.
  const rejection = await request(app)
    .put(`/api/admin/reviews/${review._id}/status`)
    .set(adminAuth)
    .send({ status: 'rejected' })
    .expect(200)

  assert.equal(rejection.body.review.status, 'rejected')

  updatedProduct = await Product.findById(product._id)
  assert.equal(updatedProduct.ratingsAverage, 0)
  assert.equal(updatedProduct.ratingsCount, 0)

  const publicReviews = await request(app)
    .get(`/api/reviews/${product._id}`)
    .expect(200)

  assert.equal(publicReviews.body.reviews.length, 0)
})