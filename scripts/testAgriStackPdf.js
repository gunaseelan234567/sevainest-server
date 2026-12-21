const assert = require('assert');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const axios = require('axios');

dotenv.config();

// Isolated mock S3 before importing controller/documentProcessor
const s3Storage = require('../utils/s3Storage');
const uploadedS3Objects = [];
s3Storage.uploadFile = async ({ buffer, key, contentType }) => {
  uploadedS3Objects.push({ key, contentType, size: buffer.length });
  return { key, bucket: 'sevainest-test-bucket' };
};
s3Storage.getSignedDownloadUrl = async (key, expiresIn) => {
  return `https://s3.amazonaws.com/sevainest-test-bucket/${key}?expires=${expiresIn}`;
};

const User = require('../models/User');
const Settings = require('../models/Settings');
const InstantService = require('../models/InstantService');
const InstantServiceTransaction = require('../models/InstantServiceTransaction');
const InstantServiceFile = require('../models/InstantServiceFile');
const WalletTransaction = require('../models/WalletTransaction');
const instantServiceController = require('../controllers/instantServiceController');

const VALID_PDF_DATA_URI =
  'data:application/pdf;base64,JVBERi0xLjQKJVRlc3QgUERGCjEgMCBvYmoKPDwgL1R5cGUgL0NhdGFsb2cgL1BhZ2VzIDIgMCBSID4+CmVuZG9iagoyIDAgb2JqCjw8IC9UeXBlIC9QYWdlcyAvS2lkcyBbIDMgMCBSIF0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWyAwIDAgNjEyIDc5MiBdID4+CmVuZG9iagp4cmVmCjAgNAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA2MCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNCAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKMTgwCiUlRU9GCg==';

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

async function run() {
  console.log('🧪 Starting AGRI STACK PDF V5 Local Verification Suite...');
  await mongoose.connect(process.env.MONGODB_URI);

  let agent1, agent2, admin, service;
  let originalSettings = null;

  try {
    // Save & set test portal Settings
    originalSettings = await Settings.findOne({ key: 'portal' }).lean();
    await Settings.findOneAndUpdate(
      { key: 'portal' },
      {
        $set: {
          neoapiBaseUrl: 'https://core.neoapix.com',
          neoapiApiKey: 'test_live_sim_key_12345',
        },
      },
      { upsert: true }
    );

    // Create isolated test users
    await User.deleteMany({
      email: { $in: ['agri.agent1@test.com', 'agri.agent2@test.com', 'agri.admin@test.com'] },
    });

    agent1 = await User.create({
      name: 'Agri Test Agent 1',
      email: 'agri.agent1@test.com',
      password: 'Password@123',
      role: 'agent',
      walletBalance: 100,
      isActivated: true,
      status: 'active',
      isEmailVerified: true,
    });

    agent2 = await User.create({
      name: 'Agri Test Agent 2',
      email: 'agri.agent2@test.com',
      password: 'Password@123',
      role: 'agent',
      walletBalance: 10, // Insufficient for ₹30
      isActivated: true,
      status: 'active',
      isEmailVerified: true,
    });

    admin = await User.create({
      name: 'Agri Test Admin',
      email: 'agri.admin@test.com',
      password: 'Password@123',
      role: 'admin',
      isActivated: true,
      status: 'active',
      isEmailVerified: true,
    });

    await InstantService.deleteMany({ name: 'TEST AGRI STACK PDF V5' });
    service = await InstantService.create({
      name: 'TEST AGRI STACK PDF V5',
      description: 'Test Agri Stack PDF V5 service',
      category: 'Other',
      provider: 'neoapi',
      endpoint: '/v5/agri/pdf.php',
      method: 'GET',
      parameters: [
        { name: 'aadhar', label: 'Aadhaar Number', type: 'text', required: true },
        {
          name: 'state',
          label: 'State',
          type: 'select',
          required: true,
          options: [{ label: 'Tamil Nadu', value: 'TN' }],
        },
      ],
      responseFields: [
        { key: 'pdf', label: 'Agri Farmer PDF', type: 'file', fileType: 'pdf' },
      ],
      serviceAmount: 30,
      status: 'active',
    });

    // Intercept axios calls via adapter to inspect exact request construction & simulate provider responses offline
    let capturedRequestConfig = null;
    let mockAxiosHandler = null;
    const originalAdapter = axios.defaults.adapter;
    axios.defaults.adapter = async (config) => {
      capturedRequestConfig = config;
      const result = await mockAxiosHandler(config);
      return {
        data: result.data,
        status: result.status || 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    };

    try {
      // 1. Successful execution + request serialization + PDF processing + wallet ₹30 deduction
      mockAxiosHandler = async () => ({
        status: 200,
        data: {
          Message: 'Success',
          sampleCode: '200',
          pdf: VALID_PDF_DATA_URI,
        },
      });

      const res1 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res1,
        (e) => { if (e) throw e; }
      );

      assert.strictEqual(res1.statusCode, 200);
      assert.strictEqual(res1.body.success, true);
      assert.strictEqual(capturedRequestConfig.url, 'https://core.neoapix.com/v5/agri/pdf.php');
      assert.strictEqual(capturedRequestConfig.method.toUpperCase(), 'GET');
      assert.deepStrictEqual(capturedRequestConfig.params, {
        aadhar: '123456789012',
        state: 'TN',
        apikey: 'test_live_sim_key_12345',
      });
      assert.strictEqual(capturedRequestConfig.headers['Content-Type'], undefined);

      const fileRef = res1.body.data.pdf;
      assert.strictEqual(fileRef.isRef, true);
      assert.strictEqual(fileRef.fileType, 'pdf');

      const updatedAgent1 = await User.findById(agent1._id);
      assert.strictEqual(updatedAgent1.walletBalance, 70);

      const walletTxn = await WalletTransaction.findOne({
        agentId: agent1._id,
        amount: 30,
        type: 'debit',
      }).sort({ createdAt: -1 });
      assert.ok(walletTxn, 'Wallet debit ledger entry must exist');
      assert.strictEqual(walletTxn.balanceAfter, 70);

      const storedFile = await InstantServiceFile.findById(fileRef.fileId);
      assert.ok(storedFile && storedFile.checksum.length === 64);
      assert.strictEqual(storedFile.mimeType, 'application/pdf');

      // File access authorization checks
      const resFileOwner = makeMockRes();
      await instantServiceController.getTransactionFile(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { transactionId: res1.body.transactionId.toString(), fileId: fileRef.fileId },
        },
        resFileOwner,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(resFileOwner.statusCode, 200);
      assert.ok(resFileOwner.body.url.includes('sevainest-test-bucket'));

      const resFileUnauth = makeMockRes();
      await instantServiceController.getTransactionFile(
        {
          user: { id: agent2._id.toString(), role: 'agent' },
          params: { transactionId: res1.body.transactionId.toString(), fileId: fileRef.fileId },
        },
        resFileUnauth,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(resFileUnauth.statusCode, 403);
      console.log('✅ Test 1 (Success, GET serialization, PDF, Wallet ₹30, File Auth): PASSED');

      // 2. Provider business failure (HTTP 200 + sampleCode "500" + Message) -> wallet refund
      mockAxiosHandler = async () => ({
        status: 200,
        data: {
          Message: 'Unable to fetch Agri Farmer PDF V5. The service is temporarily unavailable. Please try again later.',
          sampleCode: '500',
        },
      });

      const res2 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res2,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(res2.statusCode, 502);
      assert.strictEqual(res2.body.code, 'PROVIDER_BUSINESS_ERROR');
      assert.strictEqual((await User.findById(agent1._id)).walletBalance, 70);
      console.log('✅ Test 2 (Provider sampleCode 500 business failure + wallet refund): PASSED');

      // 3. Missing PDF field even with sampleCode "200" -> wallet refund
      mockAxiosHandler = async () => ({
        status: 200,
        data: {
          Message: 'Success',
          sampleCode: '200',
        },
      });
      const res3 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res3,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(res3.statusCode, 502);
      assert.strictEqual(res3.body.code, 'MISSING_PROVIDER_DOCUMENT');
      assert.strictEqual((await User.findById(agent1._id)).walletBalance, 70);
      console.log('✅ Test 3 (Missing PDF document + wallet refund): PASSED');

      // 4. Corrupt/invalid PDF payload -> FILE_PROCESSING_FAILED + wallet refund
      mockAxiosHandler = async () => ({
        status: 200,
        data: {
          Message: 'Success',
          sampleCode: '200',
          pdf: 'data:application/pdf;base64,aGVsbG8gd29ybGQ=',
        },
      });
      const res4 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res4,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(res4.statusCode, 502);
      assert.strictEqual(res4.body.code, 'FILE_PROCESSING_FAILED');
      assert.strictEqual((await User.findById(agent1._id)).walletBalance, 70);
      console.log('✅ Test 4 (Corrupt PDF magic-byte failure + wallet refund): PASSED');

      // 5. Insufficient wallet balance (agent2 has ₹10 < ₹30)
      const res5 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent2._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res5,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(res5.statusCode, 400);
      assert.strictEqual((await User.findById(agent2._id)).walletBalance, 10);
      console.log('✅ Test 5 (Insufficient balance blocked): PASSED');

      // 6. Duplicate in-flight submission -> 409 Conflict, no extra charge
      const pendingTxn = await InstantServiceTransaction.create({
        agentId: agent1._id,
        instantServiceId: service._id,
        serviceName: service.name,
        amount: 30,
        status: 'pending',
      });
      const res6 = makeMockRes();
      await instantServiceController.executeInstantService(
        {
          user: { id: agent1._id.toString(), role: 'agent' },
          params: { id: service._id.toString() },
          body: { formData: { aadhar: '123456789012', state: 'TN' } },
        },
        res6,
        (e) => { if (e) throw e; }
      );
      assert.strictEqual(res6.statusCode, 409);
      assert.strictEqual(res6.body.code, 'DUPLICATE_IN_FLIGHT');
      assert.strictEqual((await User.findById(agent1._id)).walletBalance, 70);
      await InstantServiceTransaction.findByIdAndDelete(pendingTxn._id);
      console.log('✅ Test 6 (Duplicate in-flight submission blocked): PASSED');

      console.log('\n🎉 ALL AGRI STACK PDF V5 LOCAL TESTS PASSED!');
    } finally {
      axios.defaults.adapter = originalAdapter;
    }
  } finally {
    // Cleanup test records & restore Settings
    if (service) {
      await InstantServiceFile.deleteMany({
        transactionId: {
          $in: (await InstantServiceTransaction.find({ instantServiceId: service._id }).select('_id')).map(t => t._id),
        },
      });
      await InstantServiceTransaction.deleteMany({ instantServiceId: service._id });
      await InstantService.deleteMany({ _id: service._id });
    }
    if (agent1) {
      await WalletTransaction.deleteMany({ agentId: agent1._id });
    }
    await User.deleteMany({
      email: { $in: ['agri.agent1@test.com', 'agri.agent2@test.com', 'agri.admin@test.com'] },
    });
    if (originalSettings) {
      await Settings.findOneAndUpdate({ key: 'portal' }, originalSettings);
    } else {
      await Settings.deleteMany({ key: 'portal' });
    }
    await mongoose.connection.close();
  }
}

run().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
