// routes/provider/Lab/labsOrder.js

const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { labDocUploads, labReportUpload } = require('../../../middleware/multer'); 
const { 
    getLabStats, 
    getOrders,
    getOrderDetails, // 👈 Added 
    handleOrderAction, 
    assignStaff, 
    scheduleLabCollection,
    collectLabSample,
    updateProgressStatus, 
    uploadReport ,
    getReportData,            
    uploadClientGeneratedPDF, 
    
    getReportTemplates,getReportTemplatesDropdown, // 👈 Added
    getReportTemplatesForBooking, // 👈 Added
    saveDraftResults, // 👈 Added
    getDraftResults, // 👈 Added
    getLabOrderHistory,

    getProviderLabPrescriptionRequests,
    getProviderLabPrescriptionRequestDetails,
    startLabPrescriptionReview,
    submitLabReviewBill,
    rejectLabPrescriptionRequest,
    getAvailablePhlebotomists,
    reassignDriverStaff,
    getBookingTrackingDetails,
    getPhlebotomistActiveDetail,
    labWalkInNoShow,
    markReportReady,
    addCustomParameterToLabTest
} = require('../../../controllers/provider/Lab/LabsOrder');

// Base URL: /provider/labs

// Get statistics for dashboard
router.get('/dashboard', protect('provider'), getLabStats);

// Get orders list (supports status & priority filters)
router.get('/orders', protect('provider'), getOrders); 
router.get('/order-details/:orderId', protect('provider'), getOrderDetails); // 👈 Full single order details


// Accept/Reject booking
router.patch('/order-action/:orderId', protect('provider'), handleOrderAction);

// Assign staff / phlebotomist
router.patch('/assign-staff/:orderId', protect(['lab', 'clinic-lab']), assignStaff);
// Schedule test & sample collection (Lab, Clinic-Lab & Driver)
router.patch('/schedule-collection/:orderId', protect(['lab', 'clinic-lab', 'driver']), scheduleLabCollection);
// Mark sample collected (Only Standalone Lab & Lab Driver)
router.patch('/sample-collected/:orderId', protect(['lab', 'driver']), collectLabSample);
router.post('/report-templates/custom-parameter', protect('provider'), addCustomParameterToLabTest);

// Update testing status
router.patch('/update-progress/:orderId', protect(['provider', 'clinic-lab']), updateProgressStatus);
// Mark report ready (Unified for Standalone Lab & Clinic-Lab)
router.patch('/report-ready/:orderId', protect(['lab', 'clinic-lab']), markReportReady);
 
// Upload report PDF
router.post('/upload-report/:orderId', protect('provider'), labDocUploads, uploadReport);

// 🚨 NEW REAL-TIME SMART REPORT HANDSHAKE ENDPOINTS
router.get('/report-templates', protect(['provider', 'clinic-lab']), getReportTemplates);
router.get('/report-templates/dropdown', protect(['provider', 'clinic-lab']), getReportTemplatesDropdown); // Dropdown List API
router.get('/report-templates/booking/:orderId', protect(['provider', 'clinic-lab']), getReportTemplatesForBooking); // Smart Auto-Resolver API

router.post('/save-draft/:orderId', protect(['provider', 'clinic-lab']), saveDraftResults); // Save Draft API
router.get('/get-draft/:orderId', protect(['provider', 'clinic-lab']), getDraftResults); // Get Draft API

router.get('/get-report-data/:orderId', protect(['provider', 'clinic-lab']), getReportData);
router.post('/upload-client-pdf/:orderId', protect(['provider', 'clinic-lab']), labReportUpload, uploadClientGeneratedPDF); // 👈 Replaced userReportUploads with labReportUpload

router.get('/order-history', protect('provider'), getLabOrderHistory);

// AI prescriptioin Flow
router.get(
    '/prescription-request/list', 
    protect('provider'), 
    getProviderLabPrescriptionRequests
);

router.get(
    '/prescription-request/details/:requestId', 
    protect('provider'), 
    getProviderLabPrescriptionRequestDetails
);

router.post(
    '/prescription-request/start-review/:requestId', 
    protect('provider'), 
    startLabPrescriptionReview
);

router.post(
    '/prescription-request/review/:requestId', 
    protect('provider'), 
    submitLabReviewBill
);

router.post(
    '/prescription-request/reject/:requestId', 
    protect('provider'), 
    rejectLabPrescriptionRequest
);
 
router.get('/available-phlebotomists', protect('provider'), getAvailablePhlebotomists);
 

 
// Re-assign staff / phlebotomist (Changes driver and resets timestamps)
router.patch('/reassign-staff/:orderId', protect(['lab', 'clinic-lab']), reassignDriverStaff);
 
// Get live tracking detail schema for modal popups
router.get('/booking-tracking/:orderId', protect('provider'), getBookingTrackingDetails);
router.get('/phlebotomist-detail/:phlebotomistId', protect('provider'), getPhlebotomistActiveDetail);

router.post('/walk-in/no-show', protect('provider'), labWalkInNoShow);

 



module.exports = router;