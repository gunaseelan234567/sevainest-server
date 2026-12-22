const fs = require('fs');
const path = require('path');
const Settings = require('../models/Settings');
const AuditLog = require('../models/AuditLog');
const InstantServiceFile = require('../models/InstantServiceFile');
const uploadMiddleware = require('../middleware/upload');
const {
  uploadFile,
  getSignedDownloadUrl,
  generateS3Key,
  listObjectsOlderThan,
  deleteObjects,
} = require('../utils/s3Storage');

const TRANSACTIONAL_S3_PREFIXES = [
  'applications/',
  'instant-services/transactions/',
  'proofs/',
  'card-processing/',
  'others/',
];
const TRANSACTIONAL_LOCAL_DIRS = ['applications', 'proofs', 'others'];

function getDateDaysAgoStr(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function getMaxClearableDateStr() {
  return getDateDaysAgoStr(10);
}

function validateAndParseDateRange(startDateStr, endDateStr) {
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!startDateStr || !dateRegex.test(String(startDateStr).trim()) ||
      !endDateStr || !dateRegex.test(String(endDateStr).trim())) {
    const err = new Error('Please provide valid Start Date and End Date in YYYY-MM-DD format.');
    err.statusCode = 400;
    throw err;
  }
  const cleanStart = String(startDateStr).trim();
  const cleanEnd = String(endDateStr).trim();
  const maxAllowed = getMaxClearableDateStr();

  if (cleanStart > cleanEnd) {
    const err = new Error('Start Date cannot be after End Date.');
    err.statusCode = 400;
    throw err;
  }
  if (cleanEnd > maxAllowed || cleanStart > maxAllowed) {
    const err = new Error(`Dates within the last 10 days cannot be selected. Latest selectable date is ${maxAllowed}.`);
    err.statusCode = 400;
    throw err;
  }

  const rangeStart = new Date(`${cleanStart}T00:00:00.000Z`);
  const rangeEnd = new Date(`${cleanEnd}T23:59:59.999Z`);
  if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime())) {
    const err = new Error('Invalid date range provided.');
    err.statusCode = 400;
    throw err;
  }
  return { cleanStart, cleanEnd, rangeStart, rangeEnd, maxAllowed };
}

function collectLocalFilesInRange(rangeStart, rangeEnd) {
  const uploadsRoot = path.join(__dirname, '..', 'uploads');
  const results = [];
  for (const dirName of TRANSACTIONAL_LOCAL_DIRS) {
    const dirPath = path.join(uploadsRoot, dirName);
    if (!fs.existsSync(dirPath)) continue;
    const walk = (currentDir) => {
      for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          const stat = fs.statSync(fullPath);
          if (stat.mtime >= rangeStart && stat.mtime <= rangeEnd) {
            results.push({ path: fullPath, size: stat.size });
          }
        }
      }
    };
    walk(dirPath);
  }
  return results;
}

// Helper: get or create the singleton
const getOrCreate = async () => {
  let settings = await Settings.findOne({ key: 'portal' });
  if (!settings) {
    settings = await Settings.create({ key: 'portal' });
  }
  return settings;
};

// Helper: format settings object for response with signed URLs
const formatSettingsObj = async (settings) => {
  const settingsObj = settings.toObject();
  
  if (settings.categoryOrders) {
    settingsObj.categoryOrders = Object.fromEntries(settings.categoryOrders);
  }

  settingsObj.categoryImages = {};
  if (settings.categoryImageKeys) {
    for (const [catName, key] of settings.categoryImageKeys.entries()) {
      if (key) {
        try {
          settingsObj.categoryImages[catName] = await getSignedDownloadUrl(key, 900);
        } catch (err) {
          console.error(`Failed to sign S3 category image for ${catName}:`, err);
        }
      }
    }
  }
  
  if (!settingsObj.razorpayKeyId) settingsObj.razorpayKeyId = process.env.RAZORPAY_KEY_ID;
  if (!settingsObj.cashfreeAppId) settingsObj.cashfreeAppId = process.env.CASHFREE_APP_ID;

  if (settingsObj.storage === 's3') {
    try {
      if (settingsObj.manualPaymentQRKey) {
        settingsObj.manualPaymentQR = await getSignedDownloadUrl(settingsObj.manualPaymentQRKey, 900);
      }
      if (settingsObj.welcomeImageKey) {
        settingsObj.welcomeImage = await getSignedDownloadUrl(settingsObj.welcomeImageKey, 900);
      }
    } catch (err) {
      console.error('Failed to sign S3 settings images:', err);
    }
  }

  return settingsObj;
};

// @desc    Get portal settings (public — agents need payment flags)
// @route   GET /api/settings
// @access  Private (any logged in user)
exports.getSettings = async (req, res, next) => {
  try {
    const settings = await getOrCreate();
    const settingsObj = await formatSettingsObj(settings);

    // Filter sensitive data if not admin
    if (!req.user || req.user.role !== 'admin') {
      delete settingsObj.razorpayKeySecret;
      delete settingsObj.cashfreeSecretKey;
      delete settingsObj.neoapiApiKey;
      delete settingsObj.neoapiBaseUrl;
    }

    res.status(200).json({ success: true, data: settingsObj });
  } catch (err) {
    next(err);
  }
};

// @desc    Update portal settings
// @route   PATCH /api/settings
// @access  Private/Admin
exports.updateSettings = async (req, res, next) => {
  try {
    const settings = await getOrCreate();

    const allowed = [
      'portalName', 'supportEmail', 'supportPhone', 'maintenanceMode', 'newRegistrations',
      'minTopup', 'maxTopup', 'onlinePaymentEnabled', 'offlinePaymentEnabled',
      'jwtExpiry', 'maxLoginAttempts', 'activityLogs',
      'emailNotifications', 'applicationAlerts', 'walletAlerts', 'smsNotifications',
      'agentRegistrationFee',
      'activePaymentGateway', 'razorpayKeyId', 'razorpayKeySecret',
      'cashfreeAppId', 'cashfreeSecretKey', 'cashfreeEnvironment',
      'neoapiBaseUrl', 'neoapiApiKey',
      'maxAttachmentSizeMb',
      'manualPaymentQR', 'upiId', 'welcomeText', 'welcomeImage', 'categoryOrders'
    ];

    if (req.body.maxAttachmentSizeMb !== undefined) {
      const parsedLimit = Number(req.body.maxAttachmentSizeMb);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 25) {
        return res.status(400).json({
          success: false,
          message: 'Attachment upload limit must be between 1 MB and 25 MB.'
        });
      }
      req.body.maxAttachmentSizeMb = Math.round(parsedLimit);
    }

    if (req.body.neoapiBaseUrl !== undefined) {
      const trimmedBaseUrl = String(req.body.neoapiBaseUrl).trim();
      if (trimmedBaseUrl && !/^https?:\/\/.+/i.test(trimmedBaseUrl)) {
        return res.status(400).json({
          success: false,
          message: 'Instant API Base URL must start with http:// or https://'
        });
      }
      req.body.neoapiBaseUrl = trimmedBaseUrl.replace(/\/+$/, '');
    }

    if (req.body.neoapiApiKey !== undefined) {
      req.body.neoapiApiKey = String(req.body.neoapiApiKey).trim();
    }

    allowed.forEach(field => {
      if (req.body[field] !== undefined) {
        if (field === 'categoryOrders') {
          if (typeof req.body.categoryOrders === 'object' && req.body.categoryOrders !== null) {
            settings.set('categoryOrders', req.body.categoryOrders);
            settings.markModified('categoryOrders');
          }
        } else {
          settings[field] = req.body[field];
        }
      }
    });

    if (req.files) {
      if (req.files.manualPaymentQR) {
        const uniqueKey = generateS3Key('settings', 'qr', req.files.manualPaymentQR[0].originalname);
        await uploadFile({
          buffer: req.files.manualPaymentQR[0].buffer,
          key: uniqueKey,
          contentType: req.files.manualPaymentQR[0].mimetype
        });
        settings.manualPaymentQR = `api/settings/qr`; // Placeholder fallback
        settings.manualPaymentQRKey = uniqueKey;
        settings.storage = 's3';
      }
      if (req.files.welcomeImage) {
        const uniqueKey = generateS3Key('settings', 'welcome', req.files.welcomeImage[0].originalname);
        await uploadFile({
          buffer: req.files.welcomeImage[0].buffer,
          key: uniqueKey,
          contentType: req.files.welcomeImage[0].mimetype
        });
        settings.welcomeImage = `api/settings/welcome`; // Placeholder fallback
        settings.welcomeImageKey = uniqueKey;
        settings.storage = 's3';
      }
    } else if (req.file) {
      // Fallback for single file upload
      const uniqueKey = generateS3Key('settings', 'qr', req.file.originalname);
      await uploadFile({
        buffer: req.file.buffer,
        key: uniqueKey,
        contentType: req.file.mimetype
      });
      settings.manualPaymentQR = `api/settings/qr`; // Placeholder fallback
      settings.manualPaymentQRKey = uniqueKey;
      settings.storage = 's3';
    }

    await settings.save();
    if (typeof uploadMiddleware.clearUploadLimitCache === 'function') {
      uploadMiddleware.clearUploadLimitCache();
    }
    const settingsObj = await formatSettingsObj(settings);
    res.status(200).json({ success: true, data: settingsObj });
  } catch (err) {
    next(err);
  }
};

// @desc    Upload Category Image
// @route   POST /api/settings/category-image
// @access  Private/Admin
exports.uploadCategoryImage = async (req, res, next) => {
  try {
    const { categoryName } = req.body;
    if (!categoryName) {
      return res.status(400).json({ message: 'Category name is required' });
    }
    if (!req.file) {
      return res.status(400).json({ message: 'Please upload an image file' });
    }

    const settings = await getOrCreate();
    const sanitizedCat = categoryName.replace(/[^a-zA-Z0-9]/g, '_');
    const uniqueKey = generateS3Key('settings/categories', sanitizedCat, req.file.originalname);

    await uploadFile({
      buffer: req.file.buffer,
      key: uniqueKey,
      contentType: req.file.mimetype
    });

    settings.set(`categoryImageKeys.${categoryName}`, uniqueKey);
    settings.markModified('categoryImageKeys');
    await settings.save();

    const signedUrl = await getSignedDownloadUrl(uniqueKey, 900);

    res.status(200).json({
      success: true,
      imageUrl: signedUrl,
      categoryName
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Preview storage files eligible for cleanup within a date range (excluding last 10 days)
// @route   GET /api/settings/storage/stats
// @access  Private/Admin
exports.getStorageStats = async (req, res, next) => {
  try {
    const maxAllowed = getMaxClearableDateStr();
    const startDate = req.query.startDate || getDateDaysAgoStr(30);
    const endDate = req.query.endDate || req.query.beforeDate || maxAllowed;

    let parsed;
    try {
      parsed = validateAndParseDateRange(startDate, endDate);
    } catch (valErr) {
      return res.status(valErr.statusCode || 400).json({ success: false, message: valErr.message });
    }

    const localFiles = collectLocalFilesInRange(parsed.rangeStart, parsed.rangeEnd);
    const localBytes = localFiles.reduce((sum, f) => sum + f.size, 0);

    let s3Objects = [];
    let s3Skipped = false;
    let s3Error = '';

    for (const prefix of TRANSACTIONAL_S3_PREFIXES) {
      try {
        const resList = await listObjectsOlderThan(prefix, parsed.rangeEnd, parsed.rangeStart);
        if (resList.skipped) {
          s3Skipped = true;
          break;
        }
        s3Objects = s3Objects.concat(resList.objects);
      } catch (err) {
        s3Error = err.message;
        break;
      }
    }

    const s3Bytes = s3Objects.reduce((sum, o) => sum + (o.size || 0), 0);

    res.status(200).json({
      success: true,
      data: {
        startDate: parsed.cleanStart,
        endDate: parsed.cleanEnd,
        maxClearableDate: parsed.maxAllowed,
        localCount: localFiles.length,
        localBytes,
        s3Count: s3Objects.length,
        s3Bytes,
        s3Skipped,
        s3Error,
        totalCount: localFiles.length + s3Objects.length,
        totalBytes: localBytes + s3Bytes,
      },
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Clear transactional storage files within a date range (last 10 days protected)
// @route   POST /api/settings/storage/clear
// @access  Private/Admin
exports.clearStorageBeforeDate = async (req, res, next) => {
  try {
    const { startDate, endDate, beforeDate } = req.body || {};
    let parsed;
    try {
      parsed = validateAndParseDateRange(startDate, endDate || beforeDate);
    } catch (valErr) {
      return res.status(valErr.statusCode || 400).json({ success: false, message: valErr.message });
    }

    // 1. Delete local transactional files
    const localFiles = collectLocalFilesInRange(parsed.rangeStart, parsed.rangeEnd);
    let localDeletedCount = 0;
    let localFreedBytes = 0;
    for (const file of localFiles) {
      try {
        fs.unlinkSync(file.path);
        localDeletedCount += 1;
        localFreedBytes += file.size;
      } catch (err) {
        console.error(`Failed to delete local file ${file.path}:`, err.message);
      }
    }

    // 2. Delete S3 transactional objects
    let s3Objects = [];
    let s3Skipped = false;
    let s3Error = '';
    for (const prefix of TRANSACTIONAL_S3_PREFIXES) {
      try {
        const resList = await listObjectsOlderThan(prefix, parsed.rangeEnd, parsed.rangeStart);
        if (resList.skipped) {
          s3Skipped = true;
          break;
        }
        s3Objects = s3Objects.concat(resList.objects);
      } catch (err) {
        s3Error = err.message;
        break;
      }
    }

    let s3DeletedCount = 0;
    let s3FreedBytes = 0;
    if (!s3Skipped && !s3Error && s3Objects.length > 0) {
      const keys = s3Objects.map((o) => o.key);
      const delRes = await deleteObjects(keys);
      s3DeletedCount = delRes.deletedCount;
      s3FreedBytes = s3Objects.reduce((sum, o) => sum + (o.size || 0), 0);

      // Remove matching InstantServiceFile records whose S3 keys were purged
      await InstantServiceFile.deleteMany({ storageKey: { $in: keys } });
    }

    const totalDeleted = localDeletedCount + s3DeletedCount;
    const totalFreedBytes = localFreedBytes + s3FreedBytes;

    await AuditLog.create({
      adminId: req.user.id,
      role: req.user.role || 'admin',
      actionType: 'delete',
      targetCollection: 'storage',
      targetId: `${parsed.cleanStart}_to_${parsed.cleanEnd}`,
      ipAddress: req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
      newData: {
        startDate: parsed.cleanStart,
        endDate: parsed.cleanEnd,
        localDeletedCount,
        s3DeletedCount,
        totalFreedBytes,
        s3Skipped,
      },
    });

    res.status(200).json({
      success: true,
      message: `Cleared ${totalDeleted} file(s) from ${parsed.cleanStart} to ${parsed.cleanEnd}.`,
      data: {
        startDate: parsed.cleanStart,
        endDate: parsed.cleanEnd,
        localDeletedCount,
        localFreedBytes,
        s3DeletedCount,
        s3FreedBytes,
        s3Skipped,
        s3Error,
        totalDeleted,
        totalFreedBytes,
      },
    });
  } catch (err) {
    next(err);
  }
};
