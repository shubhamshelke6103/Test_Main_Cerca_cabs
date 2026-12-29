const logger = require('../../utils/logger')
const cron = require('node-cron')

const Ride = require('../../Models/Driver/ride.model')
const socketUtils = require('../../utils/socket')
const { processComplianceAlerts } = require('../../utils/compliance.service')
const {
  HOTSPOT_INTERVAL_MINUTES,
  buildHotspotSnapshot
} = require('../../utils/hotspotSnapshot.service')

const {
  startRide,
  updateRideStartTime,
  createNotification,
  getScheduledRidesToStart,
  escalateUnconfirmedRental
} = require('../../utils/ride_booking_functions')
const { getRentalConfig } = require('../../utils/rentalPricing')
const { rideBookingQueue } = require('../queues/rideBooking.queue')

/**
 * Initialize Scheduled Ride Worker
 * Runs every 5 minutes to check for scheduled rides that need to start
 * (Single Server, No Redis)
 */
function initScheduledRideWorker () {
  console.log('🔥 initScheduledRideWorker() called')

  try {
    logger.info('🚀 Initializing Scheduled Ride Worker (single-server mode)...')

    const io = socketUtils.getSocketIO()
    if (!io) {
      throw new Error('Socket.IO instance required for scheduled worker')
    }

    // Run every 1 minute for rental dispatch (T-60m), confirmation escalation (5–10m), and reminders (T-30m / T-15m)
    cron.schedule('* * * * *', async () => {
      try {
        await queueScheduledRentalDispatches()
        await checkRentalDriverConfirmations(io)
        await sendRentalReminders(io)
      } catch (error) {
        logger.error('❌ Error in rental scheduler check:', error)
      }
    })

    // Run every 5 minutes
    cron.schedule('*/5 * * * *', async () => {
      try {
        logger.info('⏰ Scheduled ride check triggered (every 5 minutes)')
        await checkAndStartScheduledRides(io)
        await queueScheduledIntercityMatches()
        await sendIntercityReminders(io)
      } catch (error) {
        logger.error('❌ Error in scheduled ride check:', error)
      }
    })

    // Run compliance checks every day at 09:00 server time
    cron.schedule('0 9 * * *', async () => {
      try {
        logger.info('Running compliance alert check')
        await processComplianceAlerts()
      } catch (error) {
        logger.error('Error in compliance alert check:', error)
      }
    })

    // Build hotspot snapshots every 20 minutes (configurable)
    const hotspotCronExpression = `*/${HOTSPOT_INTERVAL_MINUTES} * * * *`
    cron.schedule(hotspotCronExpression, async () => {
      try {
        logger.info('Running hotspot snapshot refresh')
        const snapshot = await buildHotspotSnapshot()
        io.emit('hotspotUpdated', {
          generatedAt: snapshot.generatedAt,
          zoneCount: Array.isArray(snapshot.zones) ? snapshot.zones.length : 0
        })
      } catch (error) {
        logger.error('Error in hotspot snapshot refresh:', error)
      }
    })

    logger.info('✅ Scheduled Ride Worker initialized - running every 5 minutes')
    console.log('✅ Scheduled Ride Worker initialized')

    return { success: true }
  } catch (error) {
    logger.error(
      `❌ Failed to initialize Scheduled Ride Worker: ${error.message}`
    )
    logger.error(`   Stack: ${error.stack}`)
    throw error
  }
}

/**
 * Check for scheduled rides that need to start
 */
async function checkAndStartScheduledRides (io) {
  try {
    const now = new Date()

    logger.info('🔍 Checking for scheduled rides to start...')
    logger.info(`   Current time: ${now.toISOString()}`)

    const scheduledRides = await getScheduledRidesToStart()

    if (!scheduledRides || scheduledRides.length === 0) {
      logger.info('✅ No scheduled rides to start at this time')
      return
    }

    logger.info(
      `📋 Found ${scheduledRides.length} scheduled ride(s) to start`
    )

    for (const ride of scheduledRides) {
      try {
        await autoStartScheduledRide(ride, io)
      } catch (error) {
        logger.error(
          `❌ Error auto-starting scheduled ride ${ride._id}:`,
          error
        )
      }
    }

    logger.info(
      `✅ Completed scheduled ride check - processed ${scheduledRides.length} ride(s)`
    )
  } catch (error) {
    logger.error('❌ Error checking scheduled rides:', error)
    throw error
  }
}

async function queueScheduledIntercityMatches () {
  try {
    const now = new Date()
    const Settings = require('../../Models/Admin/settings.modal')
    const settings = await Settings.findOne()
    const leadMinutes =
      settings?.intercityPricingConfigurations?.matching?.scheduledMatchLeadMinutes || 1440
    const matchWindowStart = new Date(now.getTime() - 5 * 60 * 1000)
    const matchWindowEnd = new Date(now.getTime() + leadMinutes * 60 * 1000)

    const rides = await Ride.find({
      rideType: 'intercity',
      scheduleType: 'scheduled',
      status: 'requested',
      scheduledAt: {
        $gte: matchWindowStart,
        $lte: matchWindowEnd
      },
      'intercityMatchState.lastBatchSentAt': null
    }).select('_id')

    for (const ride of rides) {
      await rideBookingQueue.add(
        'process-ride',
        { rideId: ride._id.toString(), mode: 'intercity', batchIndex: 0 },
        { jobId: `ride_${ride._id.toString()}_intercity_batch_0` }
      )
    }
  } catch (error) {
    logger.error('❌ Error queueing scheduled intercity matches:', error)
  }
}

async function sendIntercityReminders (io) {
  try {
    const now = new Date()
    const oneDayAhead = new Date(now.getTime() + 24 * 60 * 60 * 1000)
    const oneHourAhead = new Date(now.getTime() + 60 * 60 * 1000)

    const rides = await Ride.find({
      rideType: 'intercity',
      scheduleType: 'scheduled',
      status: { $in: ['accepted', 'arrived', 'in_progress'] },
      scheduledAt: { $gte: now }
    }).populate('driver rider')

    for (const ride of rides) {
      const start = new Date(ride.scheduledAt)
      const dayWindow = Math.abs(start.getTime() - oneDayAhead.getTime()) <= 5 * 60 * 1000
      const hourWindow = Math.abs(start.getTime() - oneHourAhead.getTime()) <= 5 * 60 * 1000

      if (dayWindow && !ride.intercityMatchState?.dayReminderSentAt) {
        await sendIntercityReminderNotification(ride, '1 day', io)
        await Ride.findByIdAndUpdate(ride._id, {
          $set: { 'intercityMatchState.dayReminderSentAt': now }
        })
      }

      if (hourWindow && !ride.intercityMatchState?.hourReminderSentAt) {
        await sendIntercityReminderNotification(ride, '1 hour', io)
        await Ride.findByIdAndUpdate(ride._id, {
          $set: { 'intercityMatchState.hourReminderSentAt': now }
        })
      }
    }
  } catch (error) {
    logger.error('❌ Error sending intercity reminders:', error)
  }
}

async function sendIntercityReminderNotification (ride, label, io) {
  const formattedTime = new Date(ride.scheduledAt).toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  })

  if (ride.userSocketId) {
    io.to(ride.userSocketId).emit('bookingReminder', {
      rideId: ride._id,
      message: `Your intercity ride starts in ${label}`,
      startTime: formattedTime
    })
  }

  if (ride.driverSocketId) {
    io.to(ride.driverSocketId).emit('bookingReminder', {
      rideId: ride._id,
      message: `Your intercity ride starts in ${label}`,
      startTime: formattedTime
    })
  }

  await createNotification({
    recipientId: ride.rider._id,
    recipientModel: 'User',
    title: 'Upcoming Intercity Ride',
    message: `Your intercity ride starts in ${label} at ${formattedTime}`,
    type: 'ride_started',
    relatedRide: ride._id.toString()
  })

  if (ride.driver?._id) {
    await createNotification({
      recipientId: ride.driver._id,
      recipientModel: 'Driver',
      title: 'Upcoming Intercity Ride',
      message: `Your intercity ride starts in ${label} at ${formattedTime}`,
      type: 'ride_started',
      relatedRide: ride._id.toString()
    })
  }
}

/**
 * Auto-start a scheduled ride
 */
async function queueScheduledRentalDispatches () {
  try {
    const now = new Date()
    const Settings = require('../../Models/Admin/settings.modal')
    const settings = await Settings.findOne().lean()
    const rentalConfig = getRentalConfig(settings || {})
    if (!rentalConfig.enabled) return

    const leadMinutes = Math.min(60, Math.max(45, Number(rentalConfig.scheduling.dispatchLeadMinutes) || 60))
    const windowEnd = new Date(now.getTime() + leadMinutes * 60 * 1000)

    const rides = await Ride.find({
      rideType: 'rental',
      scheduleType: 'scheduled',
      status: 'requested',
      scheduledAt: { $gte: new Date(now.getTime() - 10 * 60 * 1000), $lte: windowEnd },
      'rentalMatchState.dispatchedAt': null
    }).select('_id').lean()

    for (const ride of rides) {
      await rideBookingQueue.add(
        'process-ride',
        { rideId: String(ride._id), mode: 'rental', batchIndex: 0 },
        { jobId: `ride_${String(ride._id)}_rental_dispatch_0` }
      )
      await Ride.findByIdAndUpdate(ride._id, {
        $set: { 'rentalMatchState.dispatchedAt': now }
      })
    }
  } catch (error) {
    logger.error('❌ Error queueing scheduled rental dispatches:', error)
  }
}

async function checkRentalDriverConfirmations (io) {
  try {
    const now = new Date()
    const overdue = await Ride.find({
      rideType: 'rental',
      status: { $in: ['accepted', 'upcoming'] },
      'rentalMatchState.confirmationStatus': 'awaiting_confirmation',
      'rentalMatchState.confirmationDeadlineAt': { $lte: now }
    }).select('_id').lean()

    for (const ride of overdue) {
      logger.warn(`⚠️ Rental ${ride._id} driver confirmation expired — escalating`)
      await escalateUnconfirmedRental(ride._id, io, 'Driver did not confirm within confirmation window')
    }
  } catch (error) {
    logger.error('❌ Error checking rental driver confirmations:', error)
  }
}

async function sendRentalReminders (io) {
  try {
    const now = new Date()
    const Settings = require('../../Models/Admin/settings.modal')
    const settings = await Settings.findOne().lean()
    const rentalConfig = getRentalConfig(settings || {})
    const r1 = Number(rentalConfig.scheduling.reminder1Minutes) || 30
    const r2 = Number(rentalConfig.scheduling.reminder2Minutes) || 15
    const lookahead = new Date(now.getTime() + (r1 + 5) * 60 * 1000)

    const rides = await Ride.find({
      rideType: 'rental',
      scheduleType: 'scheduled',
      status: { $in: ['accepted', 'upcoming'] },
      driver: { $exists: true, $ne: null },
      scheduledAt: { $gte: now, $lte: lookahead }
    }).populate('driver rider')

    for (const ride of rides) {
      const minutesLeft = (new Date(ride.scheduledAt).getTime() - now.getTime()) / 60000
      if (minutesLeft <= r1 && minutesLeft > r2 && !ride.rentalMatchState?.reminder30SentAt) {
        await sendReminderNotification(ride, `${r1} minutes`, io)
        await Ride.findByIdAndUpdate(ride._id, {
          $set: { 'rentalMatchState.reminder30SentAt': now }
        })
      }
      if (minutesLeft <= r2 && minutesLeft > 0 && !ride.rentalMatchState?.reminder15SentAt) {
        await sendReminderNotification(ride, `${r2} minutes`, io)
        await Ride.findByIdAndUpdate(ride._id, {
          $set: { 'rentalMatchState.reminder15SentAt': now }
        })
      }
    }
  } catch (error) {
    logger.error('❌ Error sending rental reminders:', error)
  }
}

async function autoStartScheduledRide (ride, io) {
  try {
    if (ride.rideType === 'intercity') {
      logger.info(`Skipping auto-start for intercity ride ${ride._id}; driver will use the standard workflow from Upcoming`)
      return
    }
    if (ride.rideType === 'rental') {
      logger.info(`Skipping auto-start for rental ride ${ride._id}; requires 4-digit start OTP verification`)
      return
    }
    logger.info(`🚀 Auto-starting scheduled ride ${ride._id}`)
    logger.info(`   Booking type: ${ride.bookingType}`)
    logger.info(`   Start time: ${ride.bookingMeta?.startTime}`)
    logger.info(`   Driver: ${ride.driver?._id}`)
    logger.info(`   Rider: ${ride.rider?._id}`)

    // Start ride
    const startedRide = await startRide(ride._id.toString())
    await updateRideStartTime(ride._id.toString())

    logger.info(`✅ Ride ${ride._id} auto-started successfully`)

    // Socket notifications
    if (startedRide.userSocketId) {
      io.to(startedRide.userSocketId).emit('rideStarted', startedRide)
      logger.info(
        `📤 Ride start sent to rider socket ${startedRide.userSocketId}`
      )
    }

    if (startedRide.driverSocketId) {
      io.to(startedRide.driverSocketId).emit('rideStarted', startedRide)
      logger.info(
        `📤 Ride start sent to driver socket ${startedRide.driverSocketId}`
      )
    }

    // DB notifications
    await createNotification({
      recipientId: startedRide.rider._id,
      recipientModel: 'User',
      title: 'Ride Started',
      message: 'Your scheduled ride has started',
      type: 'ride_started',
      relatedRide: ride._id.toString()
    })

    await createNotification({
      recipientId: startedRide.driver._id,
      recipientModel: 'Driver',
      title: 'Scheduled Booking Started',
      message:
        'Your scheduled booking has started. Please proceed to pickup location.',
      type: 'ride_started',
      relatedRide: ride._id.toString()
    })

    logger.info(`✅ Notifications created for ride ${ride._id}`)

    // Check reminders for upcoming bookings
    await checkAndSendReminderNotifications(io)
  } catch (error) {
    logger.error(
      `❌ Error auto-starting scheduled ride ${ride._id}:`,
      error
    )
    throw error
  }
}

/**
 * Check for upcoming bookings and send reminders
 */
async function checkAndSendReminderNotifications (io) {
  try {
    const now = new Date()
    const oneHourFromNow = new Date(now.getTime() + 60 * 60 * 1000)

    const upcomingRides = await Ride.find({
      bookingType: { $ne: 'INSTANT' },
      rideType: { $ne: 'rental' },
      status: 'accepted',
      'bookingMeta.startTime': {
        $gte: now,
        $lte: oneHourFromNow
      }
    }).populate('driver rider')

    for (const ride of upcomingRides) {
      const startTime = new Date(ride.bookingMeta.startTime)
      const minutesUntilStart = Math.floor(
        (startTime - now) / (60 * 1000)
      )

      if (minutesUntilStart <= 60 && minutesUntilStart > 55) {
        await sendReminderNotification(ride, '1 hour', io)
      } else if (minutesUntilStart <= 30 && minutesUntilStart > 25) {
        await sendReminderNotification(ride, '30 minutes', io)
      } else if (minutesUntilStart <= 5 && minutesUntilStart > 0) {
        await sendReminderNotification(ride, '5 minutes', io)
      }
    }
  } catch (error) {
    logger.error('❌ Error checking reminder notifications:', error)
  }
}

/**
 * Send reminder notification
 */
async function sendReminderNotification (ride, timeUntil, io) {
  try {
    const startTime = new Date(ride.bookingMeta.startTime)
    const formattedTime = startTime.toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit'
    })

    // Driver socket reminder
    if (ride.driverSocketId) {
      io.to(ride.driverSocketId).emit('bookingReminder', {
        rideId: ride._id,
        message: `You have a booking starting in ${timeUntil}`,
        startTime: formattedTime
      })
    }

    // DB notification
    await createNotification({
      recipientId: ride.driver._id,
      recipientModel: 'Driver',
      title: 'Upcoming Booking Reminder',
      message: `You have a ${ride.bookingType} booking starting in ${timeUntil} at ${formattedTime}`,
      type: 'system',
      relatedRide: ride._id.toString()
    })

    logger.info(
      `📢 Reminder sent to driver ${ride.driver._id} - starts in ${timeUntil}`
    )
  } catch (error) {
    logger.error('❌ Error sending reminder notification:', error)
  }
}

module.exports = initScheduledRideWorker
