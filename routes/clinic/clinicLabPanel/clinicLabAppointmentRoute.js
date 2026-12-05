// routes/clinic/clinicLabPanel/clinicLabAppointmentRoute.js
const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { doctorReportUploads } = require('../../../middleware/multer');
const {
    getClinicLabTestsCatalog,
    respondToClinicLabReferral,
    addOrUpdateClinicLabTests,
    updateClinicLabStatusAndReports,
    markClinicLabSampleCollected,
    toggleClinicLabTestAvailability
} = require('../../../controllers/clinic/clinicLabPanel/clinicLabAppointment');

// Base URL: /api/clinic/lab-panel

router.get('/tests-catalog', protect('clinic-lab'), getClinicLabTestsCatalog);
router.patch('/doctor-referrals/:appointmentId/respond', protect('clinic-lab'), respondToClinicLabReferral); 
router.patch('/doctor-referrals/:appointmentId/sample-collected', protect('clinic-lab'), markClinicLabSampleCollected); 

router.post('/doctor-referrals/:appointmentId/tests', protect('clinic-lab'), doctorReportUploads, addOrUpdateClinicLabTests);
router.patch('/doctor-referrals/:appointmentId/status', protect('clinic-lab'), doctorReportUploads, updateClinicLabStatusAndReports);
router.patch('/doctor-referrals/:appointmentId/tests/:testEntryId/availability', protect('clinic-lab'), toggleClinicLabTestAvailability); 

module.exports = router;