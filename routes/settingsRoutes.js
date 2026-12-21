const express = require('express');
const {
  getSettings,
  updateSettings,
  uploadCategoryImage,
  getStorageStats,
  clearStorageBeforeDate,
} = require('../controllers/settingsController');
const { protect, optionalProtect, authorize } = require('../middleware/auth');
const upload = require('../middleware/upload');

const router = express.Router();

router.get('/', optionalProtect, getSettings);
router.patch('/', protect, authorize('admin'), upload.fields([
  { name: 'manualPaymentQR', maxCount: 1 },
  { name: 'welcomeImage', maxCount: 1 }
]), updateSettings);

router.post('/category-image', protect, authorize('admin'), upload.single('image'), uploadCategoryImage);
router.get('/storage/stats', protect, authorize('admin'), getStorageStats);
router.post('/storage/clear', protect, authorize('admin'), clearStorageBeforeDate);

module.exports = router;
