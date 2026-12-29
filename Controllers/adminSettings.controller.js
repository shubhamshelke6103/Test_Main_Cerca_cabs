const mongoose = require('mongoose');
const Settings = require('../Models/Admin/settings.modal');
const {
    VEHICLE_SERVICE_KEYS,
    remapVehicleServicesInput,
    normalizeVehicleServiceDisplayNames,
    perMinuteDefaultForKey,
    priceDefaultForKey,
} = require('../utils/vehicleServicesKeys');
const {
    validateFarePricingConfig,
    validateVehicleDistanceTiers,
    seedFarePricingFromPerKmRate,
    seedVehicleDistanceTiers,
    resolveVehicleDistanceTiersFromSettings,
} = require('../utils/farePricingEngine');
const {
    getRentalConfig,
    validateRentalConfig,
    formatPublicRentalCatalog,
} = require('../utils/rentalPricing');

const ensureVehicleServiceDistanceTiers = (vehicleServices, perKmRate = 12) => {
    const out = remapVehicleServicesInput({ ...(vehicleServices || {}) });
    VEHICLE_SERVICE_KEYS.forEach((serviceKey) => {
        if (!out[serviceKey]) return;
        out[serviceKey] = {
            ...out[serviceKey],
            distanceTiers: seedVehicleDistanceTiers(
                perKmRate,
                serviceKey,
                out[serviceKey].distanceTiers || {}
            ),
        };
    });
    return out;
};

/**
 * @desc    Get all settings
 * @route   GET /settings
 */
const getSettings = async (req, res) => {
    try {
        const settings = await Settings.findOne();
        if (!settings) {
            return res.status(404).json({ message: 'Settings not found' });
        }
        res.status(200).json(settings);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching settings', error });
    }
};

/**
 * @desc    Update settings
 * @route   PUT /settings
 */
const updateSettings = async (req, res) => {
    try {
        // Get existing settings first
        let existingSettings = await Settings.findOne();
        
        // If settings don't exist, create them with the provided data
        if (!existingSettings) {
            // Ensure all required fields are present when creating new settings
            const newSettingsData = { ...req.body };
            
            // Ensure pricingConfigurations has all required fields
            if (!newSettingsData.pricingConfigurations) {
                newSettingsData.pricingConfigurations = {
                    baseFare: 0,
                    perKmRate: 12,
                    minimumFare: 100,
                    cancellationFees: 50,
                    platformFees: 10,
                    driverCommissions: 90,
                    estimatedAverageSpeedKmh: 35
                };
            }
            
            // Ensure vehicleServices have all required fields
            if (!newSettingsData.vehicleServices) {
                newSettingsData.vehicleServices = {
                    cercaZip: {
                        name: 'Cerca Zip',
                        price: 299,
                        perMinuteRate: 2,
                        seats: 4,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-zip.png'
                    },
                    cercaGlide: {
                        name: 'Cerca Glide',
                        price: 499,
                        perMinuteRate: 3,
                        seats: 6,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-glide.png'
                    },
                    cercaTitan: {
                        name: 'Cerca Titan',
                        price: 699,
                        perMinuteRate: 4,
                        seats: 8,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-titan.png'
                    }
                };
            } else {
                // Ensure each vehicle service has all required fields
                ['cercaZip', 'cercaGlide', 'cercaTitan'].forEach(serviceKey => {
                    if (newSettingsData.vehicleServices[serviceKey]) {
                        const service = newSettingsData.vehicleServices[serviceKey];
                        // Ensure perMinuteRate is set
                        if (service.perMinuteRate === undefined || service.perMinuteRate === null) {
                            service.perMinuteRate = serviceKey === 'cercaZip' ? 2 : serviceKey === 'cercaGlide' ? 3 : 4;
                        }
                        // Ensure price is set
                        if (service.price === undefined || service.price === null) {
                            service.price = serviceKey === 'cercaZip' ? 299 : serviceKey === 'cercaGlide' ? 499 : 699;
                        }
                        // Ensure other fields have defaults
                        if (!service.name) {
                            service.name = serviceKey === 'cercaZip' ? 'Cerca Zip' : serviceKey === 'cercaGlide' ? 'Cerca Glide' : 'Cerca Titan';
                        }
                        if (service.seats === undefined || service.seats === null) {
                            service.seats = serviceKey === 'cercaZip' ? 4 : serviceKey === 'cercaGlide' ? 6 : 8;
                        }
                        if (service.enabled === undefined) {
                            service.enabled = true;
                        }
                        if (!service.imagePath) {
                            service.imagePath = serviceKey === 'cercaZip' ? 'assets/cars/cerca-zip.png' : 
                                               serviceKey === 'cercaGlide' ? 'assets/cars/cerca-glide.png' : 
                                               'assets/cars/cerca-titan.png';
                        }
                    }
                });
            }
            
            // Ensure systemSettings exists
            if (!newSettingsData.systemSettings) {
                newSettingsData.systemSettings = {
                    maintenanceMode: false,
                    forceUpdate: false,
                    maintenanceMessage: null
                };
            }
            
            // Create new settings with the provided data
            const newSettings = new Settings(newSettingsData);
            await newSettings.save();
            return res.status(201).json({ 
                message: 'Settings created successfully', 
                settings: newSettings 
            });
        }

        // Prepare update object with proper merging for nested objects
        const updateData = { ...req.body };

        // Handle vehicleServices merge - preserve existing fields if not provided
        if (req.body.vehicleServices) {
            const incoming = remapVehicleServicesInput({ ...req.body.vehicleServices });
            const vehicleServices = remapVehicleServicesInput({
                ...(existingSettings.vehicleServices || {})
            });

            VEHICLE_SERVICE_KEYS.forEach(serviceKey => {
                if (incoming[serviceKey]) {
                    const existing = vehicleServices[serviceKey] || {};
                    const incomingService = incoming[serviceKey];
                    vehicleServices[serviceKey] = {
                        ...existing,
                        ...incomingService,
                        perMinuteRate: incomingService.perMinuteRate !== undefined
                            ? incomingService.perMinuteRate
                            : existing?.perMinuteRate ||
                              perMinuteDefaultForKey(serviceKey),
                        price: incomingService.price !== undefined
                            ? incomingService.price
                            : existing?.price ||
                              priceDefaultForKey(serviceKey),
                    };
                    if (incomingService.distanceTiers) {
                        vehicleServices[serviceKey].distanceTiers = {
                            ...(existing.distanceTiers || {}),
                            ...incomingService.distanceTiers,
                            tier1: {
                                ...(existing.distanceTiers?.tier1 || {}),
                                ...(incomingService.distanceTiers?.tier1 || {}),
                            },
                            tier2: {
                                ...(existing.distanceTiers?.tier2 || {}),
                                ...(incomingService.distanceTiers?.tier2 || {}),
                            },
                        };
                    }
                }
            });

            const perKm = Number(
                updateData.pricingConfigurations?.perKmRate ??
                existingSettings.pricingConfigurations?.perKmRate
            ) || 12;
            updateData.vehicleServices = ensureVehicleServiceDistanceTiers(
                vehicleServices,
                perKm
            );
        }

        // Handle pricingConfigurations merge
        if (req.body.pricingConfigurations) {
            const mergedPricing = {
                ...existingSettings.pricingConfigurations,
                ...req.body.pricingConfigurations
            };
            const perKm = Number(mergedPricing.perKmRate) || 12;
            if (req.body.pricingConfigurations.farePricing) {
                mergedPricing.farePricing = {
                    ...(existingSettings.pricingConfigurations?.farePricing || {}),
                    ...req.body.pricingConfigurations.farePricing,
                };
            } else if (!mergedPricing.farePricing) {
                mergedPricing.farePricing = seedFarePricingFromPerKmRate(
                    perKm,
                    existingSettings.pricingConfigurations?.farePricing || {}
                );
            }
            try {
                validateFarePricingConfig(mergedPricing.farePricing);
            } catch (validationErr) {
                return res.status(400).json({ message: validationErr.message });
            }
            updateData.pricingConfigurations = mergedPricing;
        }

        // Handle other nested objects similarly
        if (req.body.systemSettings) {
            updateData.systemSettings = {
                ...existingSettings.systemSettings,
                ...req.body.systemSettings
            };
        }

        if (req.body.payoutConfigurations) {
            updateData.payoutConfigurations = {
                ...existingSettings.payoutConfigurations,
                ...req.body.payoutConfigurations
            };
        }

        if (req.body.rentalPricingConfigurations) {
            try {
                validateRentalConfig(req.body.rentalPricingConfigurations);
            } catch (validationErr) {
                return res.status(400).json({ message: validationErr.message });
            }
            const existingRental = getRentalConfig(existingSettings);
            const incoming = req.body.rentalPricingConfigurations;
            const mergedRental = {
                ...existingRental,
                ...incoming,
                surgeCap: {
                    ...existingRental.surgeCap,
                    ...(incoming.surgeCap || {}),
                },
                commission: {
                    ...existingRental.commission,
                    ...(incoming.commission || {}),
                },
                cancellationFees: {
                    ...existingRental.cancellationFees,
                    ...(incoming.cancellationFees || {}),
                },
                overageRates: {
                    cercaZip: {
                        ...existingRental.overageRates.cercaZip,
                        ...(incoming.overageRates?.cercaZip || {}),
                    },
                    cercaGlide: {
                        ...existingRental.overageRates.cercaGlide,
                        ...(incoming.overageRates?.cercaGlide || {}),
                    },
                    cercaTitan: {
                        ...existingRental.overageRates.cercaTitan,
                        ...(incoming.overageRates?.cercaTitan || {}),
                    },
                },
                scheduling: {
                    ...existingRental.scheduling,
                    ...(incoming.scheduling || {}),
                },
                passThroughPolicy: {
                    ...existingRental.passThroughPolicy,
                    ...(incoming.passThroughPolicy || {}),
                },
                packages: incoming.packages !== undefined
                    ? incoming.packages
                    : existingRental.packages,
            };
            try {
                validateRentalConfig(mergedRental);
            } catch (validationErr) {
                return res.status(400).json({ message: validationErr.message });
            }
            updateData.rentalPricingConfigurations = mergedRental;
        }

        if (req.body.driverSettlementConfigurations) {
            updateData.driverSettlementConfigurations = { ...existingSettings.driverSettlementConfigurations, ...req.body.driverSettlementConfigurations };
            if (updateData.driverSettlementConfigurations.restrictNewRidesOnOverdue === true) {
                return res.status(400).json({ message: 'Ride restrictions require an approved enforcement policy; keep disabled' });
            }
        }
        // Validate vehicleServices if provided
        if (updateData.vehicleServices) {
            const vehicleServices = updateData.vehicleServices;
            const fareEnabled =
                updateData.pricingConfigurations?.farePricing?.enabled === true ||
                existingSettings.pricingConfigurations?.farePricing?.enabled === true;

            // Validate all required fields exist
            for (const serviceKey of VEHICLE_SERVICE_KEYS) {
                if (!vehicleServices[serviceKey]) continue;
                const service = vehicleServices[serviceKey];
                if (service.price === undefined || service.price < 0) {
                    return res.status(400).json({
                        message: `Invalid price for ${serviceKey}. Price must be a positive number.`,
                    });
                }
                if (service.perMinuteRate === undefined || service.perMinuteRate < 0) {
                    return res.status(400).json({
                        message: `Invalid perMinuteRate for ${serviceKey}. perMinuteRate must be a positive number.`,
                    });
                }
                if (fareEnabled && service.enabled !== false) {
                    try {
                        validateVehicleDistanceTiers(
                            service.distanceTiers,
                            `vehicleServices.${serviceKey}.distanceTiers`
                        );
                    } catch (validationErr) {
                        return res.status(400).json({ message: validationErr.message });
                    }
                }
            }
        }
        
        const updatedSettings = await Settings.findOneAndUpdate({}, updateData, {
            new: true,
            runValidators: true,
        });
        
        res.status(200).json(updatedSettings);
    } catch (error) {
        res.status(500).json({ 
            message: 'Error updating settings', 
            error: error.message || error 
        });
    }
};

/**
 * @desc    Add new settings (or update if exists)
 * @route   POST /settings
 */
const addSettings = async (req, res) => {
    try {
        // Check if settings already exist
        const existingSettings = await Settings.findOne();
        
        if (existingSettings) {
            // If settings exist, update them instead
            const updatedSettings = await Settings.findOneAndUpdate(
                {},
                req.body,
                { new: true, runValidators: true }
            );
            return res.status(200).json({ 
                message: 'Settings already existed and have been updated', 
                settings: updatedSettings 
            });
        }
        
        // If no settings exist, create new
        const settings = new Settings(req.body);
        await settings.save();
        res.status(201).json({ message: 'Settings added successfully', settings });
    } catch (error) {
        console.error('Error adding settings:', error);
        res.status(500).json({ 
            message: 'Error adding settings', 
            error: error.message,
            details: error 
        });
    }
};

/**
 * @desc    Toggle maintenance mode
 * @route   PATCH /settings/maintenance-mode
 */
const toggleMaintenanceMode = async (req, res) => {
    try {
        const { maintenanceMode } = req.body;
        const settings = await Settings.findOne();
        if (!settings) {
            return res.status(404).json({ message: 'Settings not found' });
        }
        settings.systemSettings.maintenanceMode = maintenanceMode;
        await settings.save();
        res.status(200).json({ message: 'Maintenance mode updated', maintenanceMode });
    } catch (error) {
        res.status(500).json({ message: 'Error toggling maintenance mode', error });
    }
};

/**
 * @desc    Toggle force update
 * @route   PATCH /settings/force-update
 */
const toggleForceUpdate = async (req, res) => {
    try {
        const { forceUpdate } = req.body;
        const settings = await Settings.findOne();
        if (!settings) {
            return res.status(404).json({ message: 'Settings not found' });
        }
        settings.systemSettings.forceUpdate = forceUpdate;
        await settings.save();
        res.status(200).json({ message: 'Force update status updated', forceUpdate });
    } catch (error) {
        res.status(500).json({ message: 'Error toggling force update', error });
    }
};

/**
 * @desc    Get vehicle services configuration (Public endpoint for user app)
 * @route   GET /settings/vehicle-services
 */
const getVehicleServices = async (req, res) => {
    try {
        const settings = await Settings.findOne().select('vehicleServices');
        
        if (!settings || !settings.vehicleServices) {
            // Return default values if settings don't exist
            return res.status(200).json({
                cercaZip: {
                    name: 'Cerca Zip',
                    price: 299,
                    seats: 4,
                    enabled: true,
                    imagePath: 'assets/cars/cerca-zip.png'
                },
                cercaGlide: {
                    name: 'Cerca Glide',
                    price: 499,
                    seats: 6,
                    enabled: true,
                    imagePath: 'assets/cars/cerca-glide.png'
                },
                cercaTitan: {
                    name: 'Cerca Titan',
                    price: 699,
                    seats: 8,
                    enabled: true,
                    imagePath: 'assets/cars/cerca-titan.png'
                }
            });
        }

        const plain =
            settings.vehicleServices &&
            typeof settings.vehicleServices.toObject === 'function'
                ? settings.vehicleServices.toObject()
                : { ...settings.vehicleServices }
        const vehicleServicesOut = normalizeVehicleServiceDisplayNames(
            remapVehicleServicesInput(plain)
        )
        res.status(200).json(vehicleServicesOut);
    } catch (error) {
        res.status(500).json({ message: 'Error fetching vehicle services', error });
    }
};

/**
 * @desc    Get system settings (maintenance mode, force update, app versions) - Public endpoint for user app
 * @route   GET /admin/settings/system
 */
const getSystemSettings = async (req, res) => {
    try {
        const settings = await Settings.findOne().select('systemSettings appVersions');
        
        if (!settings) {
            // Return default values if settings don't exist
            return res.status(200).json({
                maintenanceMode: false,
                forceUpdate: false,
                maintenanceMessage: null,
                userAppVersion: null
            });
        }
        
        res.status(200).json({
            maintenanceMode: settings.systemSettings?.maintenanceMode || false,
            forceUpdate: settings.systemSettings?.forceUpdate || false,
            maintenanceMessage: settings.systemSettings?.maintenanceMessage || null,
            userAppVersion: settings.appVersions?.userAppVersion || null
        });
    } catch (error) {
        res.status(500).json({ message: 'Error fetching system settings', error });
    }
};

/**
 * @desc    Get public settings (pricing configurations and vehicle services) - Public endpoint for user app
 * @route   GET /admin/settings/public
 */
const getPublicSettings = async (req, res) => {
    try {
        const settings = await Settings.findOne().select('pricingConfigurations vehicleServices paymentFeatures intercityPricingConfigurations');
        
        if (!settings) {
            // Return default values if settings don't exist
            return res.status(200).json({
                paymentFeatures: {
                    prepaidWalletEnabled: true,
                    prepaidRazorpayEnabled: false,
                },
                pricingConfigurations: {
                    baseFare: 0,
                    perKmRate: 12,
                    minimumFare: 100,
                    cancellationFees: 50,
                    platformFees: 10,
                    driverCommissions: 90,
                    estimatedAverageSpeedKmh: 35
                },
                vehicleServices: {
                    cercaZip: {
                        name: 'Cerca Zip',
                        price: 299,
                        perMinuteRate: 2,
                        seats: 4,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-zip.png'
                    },
                    cercaGlide: {
                        name: 'Cerca Glide',
                        price: 499,
                        perMinuteRate: 3,
                        seats: 6,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-glide.png'
                    },
                    cercaTitan: {
                        name: 'Cerca Titan',
                        price: 699,
                        perMinuteRate: 4,
                        seats: 8,
                        enabled: true,
                        imagePath: 'assets/cars/cerca-titan.png'
                    }
                }
            });
        }
        
        // Ensure perMinuteRate is included for each service
        let vehicleServices = settings.vehicleServices || {
            cercaZip: {
                name: 'Cerca Zip',
                price: 299,
                perMinuteRate: 2,
                seats: 4,
                enabled: true,
                imagePath: 'assets/cars/cerca-zip.png'
            },
            cercaGlide: {
                name: 'Cerca Glide',
                price: 499,
                perMinuteRate: 3,
                seats: 6,
                enabled: true,
                imagePath: 'assets/cars/cerca-glide.png'
            },
            cercaTitan: {
                name: 'Cerca Titan',
                price: 699,
                perMinuteRate: 4,
                seats: 8,
                enabled: true,
                imagePath: 'assets/cars/cerca-titan.png'
            }
        };

        // Ensure perMinuteRate exists for each service
        if (settings.vehicleServices) {
            vehicleServices = ensureVehicleServiceDistanceTiers(
                settings.vehicleServices,
                settings.pricingConfigurations?.perKmRate || 12
            );
            VEHICLE_SERVICE_KEYS.forEach(serviceKey => {
                if (vehicleServices[serviceKey]) {
                    vehicleServices[serviceKey] = {
                        ...vehicleServices[serviceKey],
                        perMinuteRate: vehicleServices[serviceKey].perMinuteRate !== undefined
                            ? vehicleServices[serviceKey].perMinuteRate
                            : perMinuteDefaultForKey(serviceKey),
                        distanceTiers: resolveVehicleDistanceTiersFromSettings(
                            {
                                pricingConfigurations: settings.pricingConfigurations,
                                vehicleServices,
                                intercityPricingConfigurations: settings.intercityPricingConfigurations,
                            },
                            serviceKey
                        ),
                    };
                }
            });
        }

        const vehicleServicesForResponse =
            normalizeVehicleServiceDisplayNames(vehicleServices)

        res.status(200).json({
            paymentFeatures: settings.paymentFeatures || {
                prepaidWalletEnabled: true,
                prepaidRazorpayEnabled: false,
            },
            pricingConfigurations: (() => {
                const pc = settings.pricingConfigurations || {
                    baseFare: 0,
                    perKmRate: 12,
                    minimumFare: 100,
                    cancellationFees: 50,
                    platformFees: 10,
                    driverCommissions: 90,
                    estimatedAverageSpeedKmh: 35,
                };
                if (!pc.farePricing) {
                    pc.farePricing = seedFarePricingFromPerKmRate(pc.perKmRate || 12);
                }
                return pc;
            })(),
            vehicleServices: vehicleServicesForResponse,
            rentalPricingConfigurations: formatPublicRentalCatalog(settings),
        });
    } catch (error) {
        res.status(500).json({ message: 'Error fetching public settings', error });
    }
};

/**
 * @desc    Get public hourly rental packages & rules
 * @route   GET /settings/rental-packages
 */
const getPublicRentalPackages = async (req, res) => {
    try {
        const settings = await Settings.findOne().lean();
        res.status(200).json({
            success: true,
            data: formatPublicRentalCatalog(settings || {}),
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error fetching rental packages',
            error: error.message || error,
        });
    }
};

module.exports = {
    getSettings,
    updateSettings,
    toggleMaintenanceMode,
    toggleForceUpdate,
    addSettings,
    getVehicleServices,
    getPublicSettings,
    getSystemSettings,
    getPublicRentalPackages,
};
