const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { pharmacyDocUploads } = require('../../../middleware/multer');
const {
    getPharmacyProfile,
    updatePharmacyProfile,
    changePharmacyPassword,
    getMyMedicines,
    getLatestPharmacyProfileRequest,
    getPharmacyBasicDetails,
    getPharmacyAccountType // 👈 Added
} = require('../../../controllers/provider/Pharmacy/PharmacyProfile');

// Base URL: /provider/pharmacy/profile

// 🌟 1. Basic/Mini Profile (name, email, phone, profileImage, role)
router.get('/basic', protect(['pharmacy', 'clinic-pharmacy']), getPharmacyBasicDetails);

// 🏥 2. Account Type Check (Standalone-Pharmacy vs Clinic-Pharmacy + Extra Dashboard Tab Flag)
router.get('/account-type', protect(['pharmacy', 'clinic-pharmacy']), getPharmacyAccountType);

// GET Request to fetch own profile
router.get('/', protect(['pharmacy', 'clinic-pharmacy']), getPharmacyProfile);

// PUT Request to update own profile
router.put('/update', protect(['pharmacy', 'clinic-pharmacy']), pharmacyDocUploads, updatePharmacyProfile);

router.patch('/change-password', protect(['pharmacy', 'clinic-pharmacy']), changePharmacyPassword);

// GET Request to fetch own medicines
router.get('/medicines', protect(['pharmacy', 'clinic-pharmacy']), getMyMedicines);

router.get('/update-status', protect(['pharmacy', 'clinic-pharmacy']), getLatestPharmacyProfileRequest);

module.exports = router;