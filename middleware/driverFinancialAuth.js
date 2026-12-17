const mongoose = require('mongoose');
const { authenticateDriver } = require('../utils/driverAuth');
const AppError = require('../utils/errors/AppError');
function requireDriverOwner(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.driverId)) return next(new AppError('Invalid driver ID', 400, { code: 'INVALID_DRIVER_ID' }));
  if (String(req.driverId) !== String(req.params.driverId)) return next(new AppError('Driver access denied', 403, { code: 'DRIVER_ACCESS_DENIED' }));
  next();
}
function financialDriverAuth(req, res, next) {
  // These routers share /drivers with unrelated routes. Do not authenticate a
  // path that belongs to a later router, and run ownership after params resolve.
  authenticateDriver(req, res, err => err ? next(err) : requireDriverOwner(req, res, next));
}
module.exports = { financialDriverAuth, requireDriverOwner };
