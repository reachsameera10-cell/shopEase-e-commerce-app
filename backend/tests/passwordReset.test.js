import assert from 'node:assert/strict'
import bcrypt from 'bcryptjs'
import test from 'node:test'
import {
  consumePasswordResetToken,
  createPasswordResetToken,
  hashPasswordResetToken,
  PASSWORD_RESET_REQUEST_RESPONSE,
  PASSWORD_RESET_TOKEN_TTL_MS,
  processPasswordResetRequest,
} from '../utils/passwordReset.js'

function createUserModel(user) {
  return {
    async findOneAndUpdate(filter, update) {
      const tokenMatches = user.passwordResetTokenHash === filter.passwordResetTokenHash
      const tokenIsLive = user.passwordResetExpiresAt > filter.passwordResetExpiresAt.$gt
      if (!tokenMatches || !tokenIsLive) return null

      user.password = update.$set.password
      delete user.passwordResetTokenHash
      delete user.passwordResetExpiresAt
      return user
    },
  }
}

function createRequestUserModel(user) {
  return {
    async findOne(filter) {
      assert.deepEqual(filter, { email: 'customer@example.com', isActive: true })
      return user
    },
    async updateOne(filter, update) {
      assert.equal(filter._id, user._id)
      assert.equal(filter.passwordResetTokenHash, user.passwordResetTokenHash)
      assert.deepEqual(update, {
        $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
      })
      delete user.passwordResetTokenHash
      delete user.passwordResetExpiresAt
    },
  }
}

test('password reset tokens are random, hashed, and expire after 15 minutes', () => {
  const now = new Date('2026-01-01T00:00:00.000Z')
  const token = createPasswordResetToken(now)

  assert.notEqual(token.token, token.tokenHash)
  assert.equal(token.tokenHash, hashPasswordResetToken(token.token))
  assert.equal(token.expiresAt.getTime(), now.getTime() + PASSWORD_RESET_TOKEN_TTL_MS)
})

test('a valid password reset token is consumed and updates the password once', async () => {
  const now = new Date()
  const reset = createPasswordResetToken(now)
  const oldPassword = 'OldPassword123!'
  const newPassword = 'NewPassword123!'
  const user = {
    password: await bcrypt.hash(oldPassword, 4),
    passwordResetTokenHash: reset.tokenHash,
    passwordResetExpiresAt: reset.expiresAt,
  }
  const consumed = await consumePasswordResetToken({
    UserModel: createUserModel(user),
    token: reset.token,
    passwordHash: await bcrypt.hash(newPassword, 4),
    now,
  })

  assert.equal(consumed, true)
  assert.equal(await bcrypt.compare(oldPassword, user.password), false)
  assert.equal(await bcrypt.compare(newPassword, user.password), true)
  assert.equal('passwordResetTokenHash' in user, false)
  assert.equal('passwordResetExpiresAt' in user, false)
})

test('expired password reset tokens are rejected', async () => {
  const now = new Date()
  const reset = createPasswordResetToken(new Date(now.getTime() - PASSWORD_RESET_TOKEN_TTL_MS - 1))
  const user = {
    passwordResetTokenHash: reset.tokenHash,
    passwordResetExpiresAt: reset.expiresAt,
  }

  assert.equal(await consumePasswordResetToken({
    UserModel: createUserModel(user),
    token: reset.token,
    passwordHash: 'bcrypt-password-hash',
    now,
  }), false)
  assert.equal(user.password, undefined)
})

test('invalid and already-used password reset tokens are rejected', async () => {
  const now = new Date()
  const reset = createPasswordResetToken(now)
  const user = {
    passwordResetTokenHash: reset.tokenHash,
    passwordResetExpiresAt: reset.expiresAt,
  }
  const UserModel = createUserModel(user)

  assert.equal(await consumePasswordResetToken({
    UserModel,
    token: createPasswordResetToken(now).token,
    passwordHash: 'invalid-token-hash',
    now,
  }), false)

  assert.equal(await consumePasswordResetToken({
    UserModel,
    token: reset.token,
    passwordHash: 'bcrypt-password-hash',
    now,
  }), true)
  assert.equal(await consumePasswordResetToken({
    UserModel,
    token: reset.token,
    passwordHash: 'second-password-hash',
    now,
  }), false)
  assert.equal(user.password, 'bcrypt-password-hash')
})

test('forgot-password requests return the same response whether an account exists', async () => {
  const noAccountResponse = await processPasswordResetRequest({
    UserModel: {
      async findOne() { return null },
    },
    email: 'customer@example.com',
    clientUrl: 'https://shop.example.com',
    async sendEmail() {
      assert.fail('Email must not be sent when no account exists')
    },
    logger: { error() { assert.fail('No email error is expected') } },
  })

  const user = {
    _id: 'customer-id',
    email: 'customer@example.com',
    async save() {},
  }
  const accountResponse = await processPasswordResetRequest({
    UserModel: createRequestUserModel(user),
    email: 'customer@example.com',
    clientUrl: 'https://shop.example.com',
    async sendEmail() {},
    logger: { error() { assert.fail('No email error is expected') } },
  })

  assert.deepEqual(noAccountResponse, PASSWORD_RESET_REQUEST_RESPONSE)
  assert.deepEqual(accountResponse, noAccountResponse)
})

test('forgot-password awaits email delivery and invalidates the token after delivery failure', async () => {
  const user = {
    _id: 'customer-id',
    email: 'customer@example.com',
    async save() {
      user.savedTokenHash = user.passwordResetTokenHash
    },
  }
  const logs = []
  let emailDeliveryCompleted = false
  let deliveredResetToken = ''
  const response = await processPasswordResetRequest({
    UserModel: createRequestUserModel(user),
    email: 'customer@example.com',
    clientUrl: 'https://shop.example.com',
    async sendEmail(_email, resetUrl) {
      const parsedUrl = new URL(resetUrl)
      assert.equal(parsedUrl.origin, 'https://shop.example.com')
      deliveredResetToken = new URLSearchParams(parsedUrl.hash.slice(1)).get('token')
      await Promise.resolve()
      emailDeliveryCompleted = true
      throw Object.assign(new Error('private provider details'), { statusCode: 503 })
    },
    logger: { error: (...args) => logs.push(args) },
  })

  assert.equal(emailDeliveryCompleted, true)
  assert.equal(user.passwordResetTokenHash, undefined)
  assert.equal(user.passwordResetExpiresAt, undefined)
  assert.deepEqual(response, PASSWORD_RESET_REQUEST_RESPONSE)
  const serializedLogs = JSON.stringify(logs)
  assert.equal(serializedLogs.includes('private provider details'), false)
  assert.equal(serializedLogs.includes('customer@example.com'), false)
  assert.equal(serializedLogs.includes(deliveredResetToken), false)
  assert.equal(serializedLogs.includes(user.savedTokenHash), false)
  assert.equal(logs[0][1].statusCode, 503)
})

test('email failure cleanup does not invalidate a newer reset token', async () => {
  const tokenAExpiry = new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS)
  const tokenBExpiry = new Date(tokenAExpiry.getTime() + 60_000)
  const tokenBHash = hashPasswordResetToken('newer-reset-token')
  const user = {
    _id: 'customer-id',
    email: 'customer@example.com',
    async save() {},
  }
  let tokenAHash
  let cleanupFilter
  const UserModel = {
    async findOne() { return user },
    async updateOne(filter, update) {
      cleanupFilter = filter
      assert.deepEqual(update, {
        $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
      })

      if (
        user._id === filter._id
        && user.passwordResetTokenHash === filter.passwordResetTokenHash
      ) {
        delete user.passwordResetTokenHash
        delete user.passwordResetExpiresAt
      }
    },
  }

  user.save = async () => {
    tokenAHash = user.passwordResetTokenHash
    user.passwordResetExpiresAt = tokenAExpiry
  }

  const response = await processPasswordResetRequest({
    UserModel,
    email: user.email,
    clientUrl: 'https://shop.example.com',
    async sendEmail() {
      assert.equal(user.passwordResetTokenHash, tokenAHash)
      user.passwordResetTokenHash = tokenBHash
      user.passwordResetExpiresAt = tokenBExpiry
      throw new Error('simulated email delivery failure')
    },
    logger: { error() {} },
  })

  assert.deepEqual(cleanupFilter, {
    _id: user._id,
    passwordResetTokenHash: tokenAHash,
  })
  assert.notEqual(tokenAHash, tokenBHash)
  assert.equal(user.passwordResetTokenHash, tokenBHash)
  assert.equal(user.passwordResetExpiresAt, tokenBExpiry)
  assert.deepEqual(response, PASSWORD_RESET_REQUEST_RESPONSE)
})

test('forgot-password keeps a generic response and safely logs cleanup failures', async () => {
  const user = {
    _id: 'customer-id',
    email: 'customer@example.com',
    async save() {},
  }
  const logs = []
  const UserModel = createRequestUserModel(user)
  UserModel.updateOne = async () => {
    throw Object.assign(new Error('database details'), { code: 'DB_FAIL' })
  }
  const response = await processPasswordResetRequest({
    UserModel,
    email: 'customer@example.com',
    clientUrl: 'https://shop.example.com',
    async sendEmail() { throw new Error('provider details') },
    logger: { error: (...args) => logs.push(args) },
  })

  assert.deepEqual(response, PASSWORD_RESET_REQUEST_RESPONSE)
  assert.equal(logs.length, 2)
  assert.equal(JSON.stringify(logs).includes('database details'), false)
  assert.equal(JSON.stringify(logs).includes('provider details'), false)
  assert.equal(logs[1][1].code, 'DB_FAIL')
})
