const mongoose = require('mongoose');

// Singleton settings document — only one ever exists, identified by key: 'portal'
const settingsSchema = new mongoose.Schema({
  key: {
    type: String,
    default: 'portal',
    unique: true
  },
  // General
  portalName: { type: String, default: 'eSevai Connect' },
  supportEmail: { type: String, default: 'support@esevai.in' },
  supportPhone: { type: String, default: '9999999999' },
  maintenanceMode: { type: Boolean, default: false },
  newRegistrations: { type: Boolean, default: true },
  // Payment
  minTopup: { type: Number, default: 100 },
  maxTopup: { type: Number, default: 50000 },
  onlinePaymentEnabled: { type: Boolean, default: true },
  offlinePaymentEnabled: { type: Boolean, default: true },
  // Security
  jwtExpiry: { type: String, default: '24h' },
  maxLoginAttempts: { type: Number, default: 5 },
  activityLogs: { type: Boolean, default: true },
  // Notifications
  emailNotifications: { type: Boolean, default: true },
  applicationAlerts: { type: Boolean, default: true },
  walletAlerts: { type: Boolean, default: true },
  smsNotifications: { type: Boolean, default: false },
  agentRegistrationFee: { type: Number, default: 100 },
  // Payment Gateways
  activePaymentGateway: { 
    type: String, 
    enum: ['cashfree', 'razorpay'], 
    default: 'cashfree' 
  },
  razorpayKeyId: { type: String, default: '' },
  razorpayKeySecret: { type: String, default: '' },
  cashfreeAppId: { type: String, default: '' },
  cashfreeSecretKey: { type: String, default: '' },
  cashfreeEnvironment: { type: String, enum: ['sandbox', 'production'], default: 'sandbox' },
  // Instant Services / NeoAPI
  neoapiBaseUrl: { type: String, default: 'https://core.neoapi.io', trim: true },
  neoapiApiKey: { type: String, default: '', trim: true },
  // Storage & Attachments
  maxAttachmentSizeMb: { type: Number, default: 1, min: 1, max: 25 },
  // Manual Payment
  manualPaymentQR: { type: String, default: '' },
  manualPaymentQRKey: { type: String, default: '' },
  upiId: { type: String, default: '' },
  // Welcome config
  welcomeText: { type: String, default: 'Welcome to eSevai Connect! We hope you have a great day.' },
  welcomeImage: { type: String, default: '' },
  welcomeImageKey: { type: String, default: '' },
  storage: { type: String, default: 'supabase' },
  categoryOrders: {
    type: Map,
    of: Number,
    default: {}
  },
  categoryImageKeys: {
    type: Map,
    of: String,
    default: {}
  },
}, {
  timestamps: true
});

module.exports = mongoose.model('Settings', settingsSchema);
