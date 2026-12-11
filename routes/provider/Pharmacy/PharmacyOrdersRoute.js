const express = require('express');
const router = express.Router();
const { protect } = require('../../../middleware/authMiddleware');
const { 
    pharmacyCreateOrder,
    getPharmacyDashboardStats,
    getPharmacyOrders, 
    getPharmacyRapidOrders,
    getPharmacyOrderDetails,
    getAvailableDrivers, 
    assignDriverManual , reassignDriverManual,updateOrderStatus,
    submitPharmacistReview,getProviderPrescriptionRequests, getProviderPrescriptionRequestDetails, startPrescriptionReview,rejectPrescriptionRequest,getCancelAndReturnOrders, trackPharmacyDrivers,
    getPharmacyOrderInvoiceDetails,handleReturnRequestAction,approveReturnAndAssignDriver, rejectReturnRequest,confirmStoreReturnReceipt,
    getPharmacyCreatedOrderList, getPharmacyCreatedOrderDetails, checkPharmacyQRPaymentStatus, generatePharmacyOrderBill,
    downloadPharmacyOrderInvoice, getUnassignedDriverOrders,
    getDriverLiveTrackDetails,
} = require('../../../controllers/provider/Pharmacy/PharmacyOrders');

// Base: /provider/pharmacy/orders


// Direct Order Creation by Chemist
router.post('/create-direct', protect('pharmacy'), pharmacyCreateOrder);
// 2. Poll/Verify QR Payment Status in Real-Time
router.get('/check-qr-payment/:orderId', protect('pharmacy'), checkPharmacyQRPaymentStatus);
// 1. List of Pharmacy-created orders (by Chemist)
router.get('/pharmacy-created/list', protect('pharmacy'), getPharmacyCreatedOrderList);
// 3. Kisi specific Pharmacy-created order ki Details (by MongoDB _id or orderId)
router.get('/pharmacy-created/details/:orderId', protect('pharmacy'), getPharmacyCreatedOrderDetails);


router.get('/dashboard-stats', protect('pharmacy'), getPharmacyDashboardStats);
router.get('/list', protect('pharmacy'), getPharmacyOrders);

//  2. NEW: Rapid Orders Only (isRapid == true)
router.get('/rapid-list', protect('pharmacy'), getPharmacyRapidOrders);
// 🌟 3. Complete Order Details API (For Both Regular & Rapid Orders)
router.get('/details/:orderId', protect('pharmacy'), getPharmacyOrderDetails);
// 🌟 NEW: Cancelled & Returned Orders for Pharmacy Vendor
router.get('/cancelled-and-returned', protect('pharmacy'), getCancelAndReturnOrders);

router.get('/available-drivers', protect('pharmacy'), getAvailableDrivers);
router.post('/assign-manual', protect('pharmacy'), assignDriverManual);
router.post('/reassign', protect('pharmacy'), reassignDriverManual);
router.patch('/status/:orderId', protect('pharmacy'), updateOrderStatus);

// ai prescription review
router.post(
    '/prescription-request/review/:requestId', protect('pharmacy')
    ,submitPharmacistReview
);
router.get(
    '/prescription-request/list', 
    protect('pharmacy'), 
    getProviderPrescriptionRequests
);

router.get(
    '/prescription-request/details/:requestId', 
    protect('pharmacy'), 
    getProviderPrescriptionRequestDetails
);

router.post(
    '/prescription-request/start-review/:requestId', 
    protect('pharmacy'), 
    startPrescriptionReview
);
router.post(
    '/prescription-request/reject/:requestId', 
    protect('pharmacy'), 
    rejectPrescriptionRequest
);


router.get('/unassigned-orders', protect(['pharmacy', 'clinic-pharmacy']), getUnassignedDriverOrders);
router.get('/track-drivers', protect(['pharmacy', 'clinic-pharmacy']), trackPharmacyDrivers);
router.get('/track-driver/:driverId', protect(['pharmacy', 'clinic-pharmacy']), getDriverLiveTrackDetails);

router.post('/generate-bill/:orderId', protect(['pharmacy', 'clinic-pharmacy']), generatePharmacyOrderBill);
router.get('/invoice/download/:orderId', protect(['pharmacy', 'clinic-pharmacy']), downloadPharmacyOrderInvoice);
router.get('/invoice/:orderId', protect(['pharmacy', 'clinic-pharmacy']), getPharmacyOrderInvoiceDetails);

// order return and refund flow
router.put('/orders/return-action/:orderId', protect('pharmacy'), handleReturnRequestAction);
router.post('/orders/return/assign-driver', protect('pharmacy'), approveReturnAndAssignDriver);
router.post('/orders/return/reject', protect('pharmacy'), rejectReturnRequest);
router.post('/orders/return/confirm-store-receipt', protect('pharmacy'), confirmStoreReturnReceipt); 
module.exports = router;