const multer = require('multer');
const path = require('path');
const Settings = require('../models/Settings');

// Keep in RAM buffer
const storage = multer.memoryStorage();

// Short-lived in-memory cache for maxAttachmentSizeMb (invalidated on settings update)
let cachedLimitMb = null;
let cacheTimestamp = 0;
const CACHE_TTL_MS = 10000;

async function getMaxAttachmentSizeMb() {
  const now = Date.now();
  if (cachedLimitMb !== null && now - cacheTimestamp < CACHE_TTL_MS) {
    return cachedLimitMb;
  }
  try {
    const doc = await Settings.findOne({ key: 'portal' }).select('maxAttachmentSizeMb').lean();
    const val = Number(doc?.maxAttachmentSizeMb);
    cachedLimitMb = Number.isFinite(val) && val >= 1 && val <= 25 ? val : 1;
  } catch {
    cachedLimitMb = 1;
  }
  cacheTimestamp = now;
  return cachedLimitMb;
}

function clearUploadLimitCache() {
  cachedLimitMb = null;
  cacheTimestamp = 0;
}

// Verify binary magic numbers (signatures) for absolute security
function verifyMagicBytes(buffer, mimetype) {
  if (!buffer || buffer.length < 4) return false;

  const hex = buffer.toString('hex', 0, 4).toLowerCase();

  // JPEG: starts with ffd8
  if (mimetype.includes('jpeg') || mimetype.includes('jpg')) {
    return hex.startsWith('ffd8');
  }

  // PNG: starts with 89504e47
  if (mimetype.includes('png')) {
    return hex === '89504e47';
  }

  // PDF: starts with 25504446 (%PDF)
  if (mimetype.includes('pdf')) {
    return hex === '25504446';
  }

  return false;
}

// Check File Type & Content Integrity
function checkFileType(file, cb) {
  const allowedExts = /jpeg|jpg|png|pdf/;
  const ext = path.extname(file.originalname).toLowerCase();
  
  const isExtValid = allowedExts.test(ext);
  const isMimeValid = allowedExts.test(file.mimetype);

  if (!isExtValid || !isMimeValid) {
    return cb(new Error('Only JPG, JPEG, PNG, and PDF files are allowed.'));
  }

  cb(null, true);
}

// Use 25MB ceiling in multer and enforce dynamic portal limit in middleware
const baseUpload = multer({
  storage: storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    checkFileType(file, cb);
  },
});

const enforceDynamicSizeLimit = async (req, res, next) => {
  const files = req.files
    ? (Array.isArray(req.files) ? req.files : Object.values(req.files).flat())
    : (req.file ? [req.file] : []);

  if (files.length === 0) return next();

  const maxMb = await getMaxAttachmentSizeMb();
  const maxBytes = maxMb * 1024 * 1024;

  for (const file of files) {
    if (file.size > maxBytes) {
      return res.status(400).json({
        success: false,
        message: `File "${file.originalname}" exceeds the maximum attachment size limit of ${maxMb} MB.`,
      });
    }
  }
  next();
};

const wrapMulterMiddleware = (multerMiddleware) => (req, res, next) => {
  multerMiddleware(req, res, (err) => {
    if (err) return next(err);
    enforceDynamicSizeLimit(req, res, next);
  });
};

const upload = {
  single: (fieldName) => wrapMulterMiddleware(baseUpload.single(fieldName)),
  array: (fieldName, maxCount) => wrapMulterMiddleware(baseUpload.array(fieldName, maxCount)),
  fields: (fields) => wrapMulterMiddleware(baseUpload.fields(fields)),
  any: () => wrapMulterMiddleware(baseUpload.any()),
  none: () => baseUpload.none(),
};

// Middleware helper to inspect uploaded buffers for magic bytes
const validateBufferIntegrity = (req, res, next) => {
  const files = req.files 
    ? (Array.isArray(req.files) ? req.files : Object.values(req.files).flat()) 
    : (req.file ? [req.file] : []);
  
  for (const file of files) {
    if (file.buffer) {
      const isValid = verifyMagicBytes(file.buffer, file.mimetype);
      if (!isValid) {
        return res.status(400).json({
          success: false,
          message: `File security scan failed: the content of ${file.originalname} does not match its extension.`
        });
      }
    }
  }
  next();
};

// 25MB multer instance for card processing documents (PDFs, templates, scans)
const cardUpload = multer({
  storage: storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB limit
  fileFilter: function (req, file, cb) {
    checkFileType(file, cb);
  },
});

// Seamless backward compatibility
upload.upload = upload;
upload.validateBufferIntegrity = validateBufferIntegrity;
upload.cardUpload = cardUpload;
upload.cardUpload.validateBufferIntegrity = validateBufferIntegrity;
upload.clearUploadLimitCache = clearUploadLimitCache;

module.exports = upload;
