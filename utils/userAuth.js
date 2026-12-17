const jwt = require('jsonwebtoken')
const mongoose = require('mongoose')
const User = require('../Models/User/user.model')
const AppError = require('./errors/AppError')

const JWT_SECRET =
  process.env.JWT_SECRET ||
  '@#@!#@dasd4234jkdh3874#$@#$#$@#$#$dkjashdlk$#442343%#$%f34234T$vtwefcEC$%'

const authenticateUser = async (req, res, next) => {
  const authHeader = req.headers.authorization || req.headers.Authorization || ''
  if (!authHeader.startsWith('Bearer ')) {
    return next(new AppError('Authentication required', 401, {
      code: 'AUTHENTICATION_REQUIRED'
    }))
  }

  let decoded
  try {
    decoded = jwt.verify(authHeader.slice(7), JWT_SECRET)
  } catch (error) {
    return next(new AppError('Invalid or expired token', 401, {
      code: 'INVALID_OR_EXPIRED_TOKEN'
    }))
  }

  const userId = decoded && (decoded.id || decoded.userId)
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    return next(new AppError('Invalid customer token', 401, {
      code: 'INVALID_CUSTOMER_TOKEN'
    }))
  }

  try {
    const user = await User.findById(userId).select('_id isActive')
    if (!user) {
      return next(new AppError('Customer account not found', 401, {
        code: 'CUSTOMER_NOT_FOUND'
      }))
    }
    if (user.isActive === false) {
      return next(new AppError('Customer account is inactive', 403, {
        code: 'CUSTOMER_INACTIVE'
      }))
    }

    req.user = { id: String(user._id) }
    req.userId = String(user._id)
    return next()
  } catch (error) {
    return next(error)
  }
}

module.exports = { authenticateUser, JWT_SECRET }
