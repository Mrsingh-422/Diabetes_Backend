// routes/clinic/clinicLabPanel/clinicLabAppointmentRoute.js
const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { doctorReportUploads } = require('../../../middleware/multer');
const {
    getClinicLabTestsCatalog,
    addOrUpdateClinicLabTests,
    updateClinicLabStatusAndReports,
    removeClinicLabAppointmentTest
} = require('../../../controllers/clinic/clinicLabPanel/clinicLabAppointment');

//////  Emdpoint: /api/clinic/lab-panel

// Lab Catalog + POST Tests & Prices + Status/Reports + Remove Test
router.get('/tests-catalog', protect( 'clinic-lab'), getClinicLabTestsCatalog);
router.post('/doctor-referrals/:appointmentId/tests', protect( 'clinic-lab'), doctorReportUploads, addOrUpdateClinicLabTests);
router.patch('/doctor-referrals/:appointmentId/status', protect( 'clinic-lab'), doctorReportUploads, updateClinicLabStatusAndReports);
router.delete('/doctor-referrals/:appointmentId/tests/:testEntryId', protect( 'clinic-lab'), removeClinicLabAppointmentTest);

module.exports = router;