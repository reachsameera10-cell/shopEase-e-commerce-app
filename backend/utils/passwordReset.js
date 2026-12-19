import { createHash, randomBytes } from 'node:crypto'

export const PASSWORD_RESET_TOKEN_TTL_MS = 15 * 60 * 1000
export const PASSWORD_RESET_REQUEST_RESPONSE = Object.freeze({
  message: 'If an account exists for that email, a password reset link has been sent.',
})

export function hashPasswordResetToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export function createPasswordResetToken(now = new Date()) {
  const token = randomBytes(32).toString('base64url')
  return {
    token,
    tokenHash: hashPasswordResetToken(token),
    expiresAt: new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_MS),
  }
}

function getSafeErrorDetails(error) {
  const details = {}
  if (
    typeof error?.name === 'string'
    && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name)
  ) {
    details.errorType = error.name
  }
  if (
    typeof error?.code === 'string'
    && /^[A-Za-z0-9_.-]{1,40}$/.test(error.code)
  ) {
    details.code = error.code
  }
  if (Number.isInteger(error?.statusCode)) {
    details.statusCode = error.statusCode
  }
  return details
}

export async function processPasswordResetRequest({
  UserModel,
  email,
  clientUrl,
  sendEmail,
  logger = console,
}) {
  const user = await UserModel.findOne({ email, isActive: true })
  if (!user) return PASSWORD_RESET_REQUEST_RESPONSE

  const resetToken = createPasswordResetToken()
  user.passwordResetTokenHash = resetToken.tokenHash
  user.passwordResetExpiresAt = resetToken.expiresAt
  await user.save()

  const resetUrl = new URL('/reset-password', clientUrl)
  resetUrl.hash = new URLSearchParams({ token: resetToken.token }).toString()

  try {
    await sendEmail(user.email, resetUrl.toString())
  } catch (error) {
    logger.error('Password reset email delivery failed', getSafeErrorDetails(error))
    try {
      await UserModel.updateOne(
        { _id: user._id, passwordResetTokenHash: resetToken.tokenHash },
        { $unset: { passwordResetTokenHash: 1, passwordResetExpiresAt: 1 } },
      )
    } catch (cleanupError) {
      logger.error(
        'Failed to invalidate password reset token after email delivery failure',
        getSafeErrorDetails(cleanupError),
      )
    }
  }

  return PASSWORD_RESET_REQUEST_RESPONSE
}

export async function consumePasswordResetToken({ UserModel, token, passwordHash, now = new Date() }) {
  const user = await UserModel.findOneAndUpdate(
    {
      passwordResetTokenHash: hashPasswordResetToken(token),
      passwordResetExpiresAt: { $gt: now },
    },
    {
      $set: { password: passwordHash },
      $unset: {
        passwordResetTokenHash: 1,
        passwordResetExpiresAt: 1,
      },
    },
    { new: true, runValidators: true },
  )

  return Boolean(user)
}
