
import assert from 'node:assert/strict'
import test, { before, after } from 'node:test'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../models/User.js'

let mongoServer
let app

before(async () => {
  mongoServer = await MongoMemoryServer.create()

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
