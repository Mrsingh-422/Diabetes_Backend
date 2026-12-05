// routes/clinic/clinicPharmacyRoute.js
const express = require('express');
const router = express.Router();
const { protect } = require('../../middleware/authMiddleware');
const { pharmacyDocUploads } = require('../../middleware/multer'); 
const { doctorReportUploads } = require('../../middleware/multer'); 


const {
    addClinicPharmacy,
    getMyClinicPharmacies,
    getSingleClinicPharmacy,
    updateClinicPharmacy,
    toggleClinicPharmacyStatus,
    deleteClinicPharmacy,
    getClinicPharmacyTimings,
    updateClinicPharmacyTimings,
    getClinicPharmacyDoctorReferrals,
    getClinicPharmacyDoctorReferralById,
    getClinicPharmacyMedicinesCatalog,
    respondToClinicPharmacyReferral,
    addOrUpdateClinicPharmacyMedicines,
    updateClinicPharmacyStatusAndBill,
    toggleClinicPharmacyMedicineAvailability
} = require('../../controllers/clinic/clinicPharmacyController');

// Base Route: /api/clinic/pharmacy

// 1. Create New Clinic Pharmacy (Protected with protect('clinic') & pharmacyDocUploads)
router.post('/add', protect('clinic'), pharmacyDocUploads, addClinicPharmacy);

// 2. Get All Pharmacies of Logged-In Clinic
router.get('/my-pharmacies', protect('clinic'), getMyClinicPharmacies);

// 3. Get Single Pharmacy Details
router.get('/details/:id', protect('clinic'), getSingleClinicPharmacy);

// 4. Update Pharmacy (Submits approval request to Admin if approved)
router.put('/update/:id', protect('clinic'), pharmacyDocUploads, updateClinicPharmacy);

// 5. Toggle Active/Inactive Status
router.patch('/toggle-status/:id', protect('clinic'), toggleClinicPharmacyStatus);

// 6. Delete Pharmacy
router.delete('/delete/:id', protect('clinic'), deleteClinicPharmacy);

router.get('/timings', protect('clinic'), getClinicPharmacyTimings);
router.put('/timings/update', protect('clinic'), updateClinicPharmacyTimings);

// Direct Read-Only Doctor Pharmacy Medicine Requests (No Accept/Reject)
router.get('/doctor-referrals', protect(['clinic-pharmacy', 'clinic']), getClinicPharmacyDoctorReferrals);
router.get('/doctor-referrals/:appointmentId', protect(['clinic-pharmacy', 'clinic']), getClinicPharmacyDoctorReferralById);

// New Clinic-Pharmacy 5-API Flow (Only clinic-pharmacy role access)
router.get('/medicines-catalog', protect('clinic-pharmacy'), getClinicPharmacyMedicinesCatalog);
router.patch('/doctor-referrals/:appointmentId/respond', protect('clinic-pharmacy'), respondToClinicPharmacyReferral);

router.post('/doctor-referrals/:appointmentId/medicines', protect('clinic-pharmacy'), doctorReportUploads, addOrUpdateClinicPharmacyMedicines);

router.patch('/doctor-referrals/:appointmentId/medicines/:medicineEntryId/availability', protect('clinic-pharmacy'), toggleClinicPharmacyMedicineAvailability);

router.patch('/doctor-referrals/:appointmentId/status', protect('clinic-pharmacy'), doctorReportUploads, updateClinicPharmacyStatusAndBill);



module.exports = router;