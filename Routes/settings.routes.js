const express = require('express')
const {
  getVehicleServices,
  getPublicSettings,
  getSystemSettings,
  getPublicRentalPackages,
} = require('../Controllers/adminSettings.controller.js')

const router = express.Router()

router.get('/vehicle-services', getVehicleServices)
router.get('/public', getPublicSettings)
router.get('/system', getSystemSettings)
router.get('/rental-packages', getPublicRentalPackages)

module.exports = router
