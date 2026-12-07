// routes/clinic/clinicLabPanel/clinicLabAppointmentRoute.js
const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { doctorReportUploads } = require('../../../middleware/multer');
const {
    getClinicLabTestsCatalog,
    respondToClinicLabReferral,
    scheduleClinicLabCollection,
    getClinicLabPhlebotomists,
    assignClinicLabPhlebotomist,
    markClinicLabSampleCollected,
    addOrUpdateClinicLabTests,
    toggleClinicLabTestAvailability,
    updateClinicLabStatusAndReports,

} = require('../../../controllers/clinic/clinicLabPanel/clinicLabAppointment');

// Base URL: /api/clinic/lab-panel

router.get('/tests-catalog', protect('clinic-lab'), getClinicLabTestsCatalog);
router.get('/phlebotomists', protect('clinic-lab'), getClinicLabPhlebotomists);

router.patch('/doctor-referrals/:appointmentId/respond', protect('clinic-lab'), respondToClinicLabReferral);
router.patch('/doctor-referrals/:appointmentId/schedule-collection', protect('clinic-lab'), scheduleClinicLabCollection);
router.patch('/doctor-referrals/:appointmentId/assign-phlebotomist', protect('clinic-lab'), assignClinicLabPhlebotomist);
router.patch('/doctor-referrals/:appointmentId/sample-collected', protect('clinic-lab'), markClinicLabSampleCollected);

router.post('/doctor-referrals/:appointmentId/tests', protect('clinic-lab'), doctorReportUploads, addOrUpdateClinicLabTests);
router.patch('/doctor-referrals/:appointmentId/tests/:testEntryId/availability', protect('clinic-lab'), toggleClinicLabTestAvailability);
router.patch('/doctor-referrals/:appointmentId/status', protect('clinic-lab'), doctorReportUploads, updateClinicLabStatusAndReports);


module.exports = router;