const mongoose = require("mongoose");
const Vendor = require("../../Models/vendor/vendor.models");
const VendorPayout = mongoose.model("VendorPayout");
const Driver = require("../../Models/Driver/driver.model");
const AdminEarnings = require("../../Models/Admin/adminEarnings.model");
const logger = require("../../utils/logger");
const { queueExternalAlertEmail } = require("../../utils/alerting.service");
const {
  getMissingDriverApprovalDocuments,
  getDriverApprovalSummary,
} = require("../../utils/driverApproval.service");
const { resolveAggregateVehicleStatus: resolveVendorDriverVehicleStatus } = require("../../utils/driverVehicleAggregateStatus.js");

const roundCurrency = (value) => Math.round((Number(value) || 0) * 100) / 100;
const ADMIN_VENDOR_FILTER_VALUES = ["ALL", "VERIFIED", "PENDING", "REJECTED"];

const DOCUMENT_TYPE_LABELS = {
  AADHAAR_CARD: 'Aadhaar Card',
  PAN_CARD: 'PAN Card',
  DRIVING_LICENSE: 'Driving License',
  GST_CERTIFICATE: 'GST Certificate',
  BUSINESS_LICENSE: 'Business License',
  PASSPORT: 'Passport',
  VOTER_ID: 'Voter ID',
  DOCUMENT: 'Document'
};

const normalizeDocumentTypeKey = (value) => String(value || '')
  .trim()
  .replace(/[^a-zA-Z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '')
  .toUpperCase();

const inferDocumentTypeFromName = (value) => {
  const normalized = String(value || '').toLowerCase();
  if (normalized.includes('aadhaar') || normalized.includes('aadhar')) return 'AADHAAR_CARD';
  if (normalized.includes('pan')) return 'PAN_CARD';
  if (normalized.includes('license') || normalized.includes('licence') || normalized.includes('dl')) return 'DRIVING_LICENSE';
  if (normalized.includes('gst')) return 'GST_CERTIFICATE';
  if (normalized.includes('business')) return 'BUSINESS_LICENSE';
  if (normalized.includes('passport')) return 'PASSPORT';
  if (normalized.includes('voter')) return 'VOTER_ID';
  return null;
};

const getDocumentDisplayName = (documentType, url, fallbackIndex = 0) => {
  const normalizedType = normalizeDocumentTypeKey(documentType);
  if (normalizedType && DOCUMENT_TYPE_LABELS[normalizedType]) {
    return DOCUMENT_TYPE_LABELS[normalizedType];
  }

  const inferredType = inferDocumentTypeFromName(documentType || url);
  if (inferredType && DOCUMENT_TYPE_LABELS[inferredType]) {
    return DOCUMENT_TYPE_LABELS[inferredType];
  }

  return `Document ${fallbackIndex + 1}`;
};

const normalizeStoredDocumentEntry = (req, document, index = 0) => {
  const rawDocument = typeof document === 'string'
    ? { documentType: inferDocumentTypeFromName(document), documentUrl: document }
    : document || {};
  const rawUrl = String(rawDocument.documentUrl || rawDocument.url || '').trim();
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  let documentUrl = rawUrl;

  if (rawUrl && !/^https?:\/\//i.test(rawUrl)) {
    const path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
    documentUrl = `${baseUrl}${path}`;
  }

  const documentType = normalizeDocumentTypeKey(
    rawDocument.documentType || inferDocumentTypeFromName(rawUrl)
  );

  return {
    documentType: documentType || null,
    documentName: getDocumentDisplayName(documentType, rawUrl, index),
    documentUrl,
  };
};

const normalizeAdminVendorFilter = (value) => {
  if (!value) return "ALL";
  const normalized = String(value).trim().toUpperCase();
  return ADMIN_VENDOR_FILTER_VALUES.includes(normalized) ? normalized : null;
};

const queueVendorApprovalEmail = (vendor) => {
  if (!vendor?.email) return;

  setImmediate(async () => {
    try {
      await queueExternalAlertEmail({
        channel: "email",
        to: vendor.email,
        subject: "Vendor account approved",
        message: `Hi ${vendor.ownerName || vendor.businessName || "Vendor"}, your vendor account has been approved by Cerca admin.`,
        metadata: {
          purpose: "vendor_account_approved",
          vendorId: vendor._id,
          actor: "ADMIN",
        },
      });
    } catch (emailError) {
      logger.error(
        `Vendor approval email queue error for ${vendor.email}: ${emailError.message}`
      );
    }
  });
};

const getVendorDisplayStatus = (vendor) => {
  if (!vendor) return "PENDING";
  if (vendor.vendorReviewStatus === "REJECTED") return "REJECTED";
  if (vendor.vendorReviewStatus === "APPROVED" && vendor.isVerified) {
    return vendor.isActive ? "ACTIVE" : "INACTIVE";
  }
  return "PENDING";
};

const serializeVendorForResponse = (vendorDoc) => {
  if (!vendorDoc) return vendorDoc;

  const vendor = vendorDoc.toObject ? vendorDoc.toObject() : { ...vendorDoc };
  const displayStatus = getVendorDisplayStatus(vendor);

  if (displayStatus !== "ACTIVE" && displayStatus !== "INACTIVE") {
    vendor.isActive = false;
  }
  vendor.status = displayStatus;
  vendor.approvalStatus = displayStatus;
  vendor.vendorReviewStatus = vendor.vendorReviewStatus || displayStatus;

  return vendor;
};

const pickVehicleInfoSummary = (vi) => {
  if (!vi || typeof vi !== "object") return null;
  return {
    make: vi.make || null,
    model: vi.model || null,
    year: vi.year || null,
    licensePlate: vi.licensePlate || null,
    color: vi.color || null,
    vehicleType: vi.vehicleType || null,
  };
};

const serializeVendorDriverSummary = (driverDoc) => {
  if (!driverDoc) return driverDoc;

  const driver = driverDoc.toObject ? driverDoc.toObject() : { ...driverDoc };
  const approvalWorkflow = getDriverApprovalSummary(driverDoc);
  return {
    id: driver._id,
    _id: driver._id,
    name: driver.name,
    email: driver.email || null,
    phone: driver.phone || null,
    isVerified: Boolean(driver.isVerified),
    isActive: Boolean(driver.isActive),
    isOnline: Boolean(driver.isOnline),
    totalEarnings: roundCurrency(driver.totalEarnings || 0),
    rideRejectionCount: Number(driver.rideRejectionCount || 0),
    createdAt: driver.createdAt || null,
    updatedAt: driver.updatedAt || null,
    approvalStatus: approvalWorkflow.status,
    approvalWorkflow,
    missingDocuments: getMissingDriverApprovalDocuments(driverDoc),
    vehicleStatus: resolveVendorDriverVehicleStatus(driverDoc),
    vendorDriverCategory: driver.vendorDriverCategory || null,
    rating:
      driver.rating != null && !Number.isNaN(Number(driver.rating))
        ? Number(driver.rating)
        : null,
    totalRatings:
      driver.totalRatings != null && !Number.isNaN(Number(driver.totalRatings))
        ? Number(driver.totalRatings)
        : null,
    vehicleInfo: pickVehicleInfoSummary(driver.vehicleInfo),
    pendingVehicleInfo: driver.pendingVehicleInfo
      ? {
          approvalStatus: driver.pendingVehicleInfo.approvalStatus || null,
          approvalRoutedTo: driver.pendingVehicleInfo.approvalRoutedTo || null,
        }
      : null,
    isPriorityDriver: Boolean(driver.isPriorityDriver),
    profilePic: driver.profilePic || null,
  };
};

const matchesAdminVendorFilter = (vendor, filter) => {
  if (filter === "ALL") return true;
  if (filter === "VERIFIED") {
    return vendor.vendorReviewStatus === "APPROVED" && vendor.isVerified === true;
  }
  if (filter === "PENDING") {
    return vendor.status === "PENDING";
  }
  if (filter === "REJECTED") {
    return vendor.status === "REJECTED";
  }
  return true;
};

const calculateVendorCommission = (vendor, driverEarning) => {
  const normalizedDriverEarning = Number(driverEarning) || 0;
  if (!vendor || normalizedDriverEarning <= 0) return 0;

  if (vendor.commissionType === "FIXED") {
    return roundCurrency(
      Math.min(Number(vendor.commissionValue) || 0, normalizedDriverEarning)
    );
  }

  return roundCurrency(
    normalizedDriverEarning * ((Number(vendor.commissionValue) || 0) / 100)
  );
};

const syncVendorFinancialFields = async (vendorId) => {
  const vendor = await Vendor.findById(vendorId)
    .select("commissionType commissionValue")
    .lean();

  if (!vendor) {
    return null;
  }

  const drivers = await Driver.find({ vendorId }).select("_id").lean();
  const driverIds = drivers.map((driver) => driver._id);

  if (driverIds.length === 0) {
    await Vendor.findByIdAndUpdate(vendorId, {
      $set: {
        walletBalance: 0,
        totalEarnings: 0,
        totalRides: 0,
      },
    });
    return true;
  }

  const [completedEarnings, payouts] = await Promise.all([
    AdminEarnings.find({
      driverId: { $in: driverIds },
      paymentStatus: "completed",
    })
      .select("driverEarning")
      .lean(),
    VendorPayout.find({
      vendor: vendorId,
      status: { $in: ["PENDING", "PROCESSING", "COMPLETED"] },
    })
      .select("amount relatedEarnings")
      .lean(),
  ]);

  const reservedEarningIds = new Set();
  payouts.forEach((payout) => {
    if (!Array.isArray(payout.relatedEarnings)) return;
    payout.relatedEarnings.forEach((earningId) => {
      if (earningId) reservedEarningIds.add(earningId.toString());
    });
  });

  const totalCompletedCommission = roundCurrency(
    completedEarnings.reduce(
      (sum, earning) =>
        sum + calculateVendorCommission(vendor, earning.driverEarning),
      0
    )
  );

  const availableBalance = roundCurrency(
    completedEarnings.reduce((sum, earning) => {
      const earningId = earning._id ? earning._id.toString() : null;
      if (!earningId || reservedEarningIds.has(earningId)) {
        return sum;
      }
      return sum + calculateVendorCommission(vendor, earning.driverEarning);
    }, 0)
  );

  await Vendor.findByIdAndUpdate(vendorId, {
    $set: {
      walletBalance: availableBalance,
      totalEarnings: totalCompletedCommission,
      totalRides: completedEarnings.length,
    },
  });

  return true;
};

// ======================================
// Get All Vendors
// ======================================
exports.getAllVendors = async (req, res) => {
  try {
    const filter = normalizeAdminVendorFilter(req.query.filter || req.query.status);
    if (!filter) {
      return res.status(400).json({
        message: `Invalid vendor filter. Use one of: ${ADMIN_VENDOR_FILTER_VALUES.join(", ")}`
      });
    }

    const vendors = await Vendor.find().select("-password");
    const serializedVendors = vendors.map(serializeVendorForResponse);
    const filteredVendors = serializedVendors.filter((vendor) =>
      matchesAdminVendorFilter(vendor, filter)
    );

    res.json({
      total: filteredVendors.length,
      filter,
      vendors: filteredVendors
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================================
// Get Single Vendor Profile
// ======================================
exports.getVendorById = async (req, res) => {
  try {
    const vendorId = req.params.id;
    const [vendor, associatedDrivers] = await Promise.all([
      Vendor.findById(vendorId).select("-password"),
      Driver.find({ vendorId }).sort({ createdAt: -1 }),
    ]);

    if (!vendor) {
      return res.status(404).json({ message: "Vendor not found" });
    }

    const serializedVendor = serializeVendorForResponse(vendor);
    const drivers = associatedDrivers.map(serializeVendorDriverSummary);

    res.json({
      ...serializedVendor,
      driverCount: drivers.length,
      totalDrivers: drivers.length,
      drivers,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================================
// Get Vendor Documents (for admin – list with full URLs)
// ======================================
exports.getVendorDocuments = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.id).select("documents");

    if (!vendor) {
      return res.status(404).json({ message: "Vendor not found" });
    }

    const documents = (vendor.documents || []).map((document, index) =>
      normalizeStoredDocumentEntry(req, document, index)
    );

    res.status(200).json({ documents });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ======================================
// Verify Vendor
// ======================================
exports.verifyVendor = async (req, res) => {
  try {
    const { vendorId } = req.body;

    if (!vendorId) {
      return res.status(400).json({
        message: "vendorId is required"
      });
    }

    const vendor = await Vendor.findById(vendorId);

    if (!vendor) {
      return res.status(404).json({
        message: "Vendor not found"
      });
    }

    vendor.isVerified = true;
    vendor.isActive = true;
    vendor.rejectionReason = null;
    vendor.allowDocumentResubmit = false;
    vendor.vendorReviewStatus = "APPROVED";

    await vendor.save();
    queueVendorApprovalEmail(vendor);

    res.json({
      success: true,
      message: "Vendor verified successfully",
      vendor: serializeVendorForResponse(vendor)
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ======================================
// Reject Vendor
// ======================================
exports.rejectVendor = async (req, res) => {
  try {
    const { vendorId, reason: rawReason, allowDocumentResubmit } = req.body;

    if (!vendorId) {
      return res.status(400).json({
        message: "vendorId is required"
      });
    }

    const reason = String(rawReason || "").trim();
    if (!reason) {
      return res.status(400).json({
        message: "Rejection reason is required"
      });
    }

    const vendor = await Vendor.findById(vendorId);

    if (!vendor) {
      return res.status(404).json({
        message: "Vendor not found"
      });
    }

    vendor.isVerified = false;
    vendor.isActive = false;
    vendor.rejectionReason = reason;
    vendor.allowDocumentResubmit = Boolean(allowDocumentResubmit);
    vendor.vendorReviewStatus = "REJECTED";

    await vendor.save();
    queueVendorRejectionEmail(vendor, reason);

    res.json({
      success: true,
      message: "Vendor rejected successfully",
      vendor: serializeVendorForResponse(vendor)
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ======================================
// Block Vendor
// ======================================
exports.blockVendor = async (req, res) => {
  try {
    const { vendorId } = req.body;

    if (!vendorId) {
      return res.status(400).json({
        message: "vendorId is required"
      });
    }

    const vendor = await Vendor.findById(vendorId);

    if (!vendor) {
      return res.status(404).json({
        message: "Vendor not found"
      });
    }

    vendor.isActive = false;

    await vendor.save();

    res.json({
      success: true,
      message: "Vendor blocked successfully",
      vendor: serializeVendorForResponse(vendor)
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ======================================
// Unblock Vendor
// ======================================
// exports.unblockVendor = async (req, res) => {
//   try {
//     const vendor = await Vendor.findById(req.params.id);

//     if (!vendor) {
//       return res.status(404).json({ message: "Vendor not found" });
//     }

//     vendor.isActive = true;
//     await vendor.save();

//     res.json({ message: "Vendor unblocked successfully" });
//   } catch (error) {
//     res.status(500).json({ message: error.message });
//   }
// };

exports.unblockVendor = async (req, res) => {
  try {
    const { vendorId } = req.body;

    if (!vendorId) {
      return res.status(400).json({
        message: "vendorId is required"
      });
    }

    const vendor = await Vendor.findById(vendorId);

    if (!vendor) {
      return res.status(404).json({
        message: "Vendor not found"
      });
    }

    if (!vendor.isVerified || vendor.vendorReviewStatus !== "APPROVED") {
      return res.status(400).json({
        message: "Vendor must be approved before it can be activated"
      });
    }

    vendor.isActive = true;

    await vendor.save();

    res.json({
      success: true,
      message: "Vendor unblocked successfully",
      vendor: serializeVendorForResponse(vendor)
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Vendor payout list/process: use payments.controller via Routes/Admin/vendor.routes.js (wallet-safe).
