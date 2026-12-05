// routes/clinic/clinicDoctorPannel/clinicDocCasesRoute.js
const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');

const {
    getClinicDoctorOpdList,
    getClinicDoctorOpdById,
    getClinicDoctorIpdList,
    getClinicDoctorIpdById,
    getClinicDoctorEmergencyList,
    getClinicDoctorEmergencyById,
    callNextClinicOpdToken,
    skipClinicOpdToken,
    recallSkippedClinicOpdToken,
    startClinicIpdPatient,
    getClinicDoctorReferredCasesList,
    getClinicDoctorReferredCaseById,
    transferClinicIpdPatient,
    respondToClinicIpdTransfer,
    completeClinicIpdCaseByDoctor,
    getClinicDoctorBedsideCasesList
} = require('../../../controllers/clinic/clinicDoctorPannel/clinicDocCases');

// Base Route: /api/clinic/doctor-panel

// --- OPD (Consultation Appointments & Token Queue Actions) ---
router.get('/opd/appointments', protect('clinic-doctor'), getClinicDoctorOpdList);
router.get('/opd/appointments/:id', protect('clinic-doctor'), getClinicDoctorOpdById);
router.patch('/opd/call-next-token', protect('clinic-doctor'), callNextClinicOpdToken);
router.patch('/opd/skip-token/:id', protect('clinic-doctor'), skipClinicOpdToken);
router.patch('/opd/recall-token/:id', protect('clinic-doctor'), recallSkippedClinicOpdToken);


// --- REFERRED CASES ONLY (Booked via Clinic Reception for this Doctor) ---
router.get('/referred/appointments', protect('clinic-doctor'), getClinicDoctorReferredCasesList);

// not needed router.get('/referred/appointments/:id', protect('clinic-doctor'), getClinicDoctorReferredCaseById);
router.get('/referred/appointments/:id', protect('clinic-doctor'), getClinicDoctorReferredCaseById);


// --- BEDSIDE CASES ONLY (OPD + IPD + EMERGENCY) ---
router.get('/bedside/appointments', protect('clinic-doctor'), getClinicDoctorBedsideCasesList);

// --- IPD (Ward / Bed Admissions) ---
router.get('/ipd/appointments', protect('clinic-doctor'), getClinicDoctorIpdList);
router.get('/ipd/appointments/:id', protect('clinic-doctor'), getClinicDoctorIpdById);
router.patch('/ipd/appointments/:id/start', protect('clinic-doctor'), startClinicIpdPatient);



// --- EMERGENCY ---
router.get('/emergency/appointments', protect('clinic-doctor'), getClinicDoctorEmergencyList);
router.get('/emergency/appointments/:id', protect('clinic-doctor'), getClinicDoctorEmergencyById);


router.post('/ipd/appointments/:id/transfer', protect('clinic-doctor'), transferClinicIpdPatient);
router.patch('/ipd/appointments/:id/transfer/respond', protect('clinic-doctor'), respondToClinicIpdTransfer);
router.patch('/ipd/appointments/:id/complete', protect('clinic-doctor'), completeClinicIpdCaseByDoctor);

module.exports = router;