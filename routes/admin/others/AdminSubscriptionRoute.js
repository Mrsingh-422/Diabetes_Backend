const express = require('express');
const router = express.Router();
const { protect, checkRoleAccess } = require('../../../middleware/authMiddleware');
const {
    createSubscriptionPlanByAdmin,
    getAllSubscriptionPlansByAdmin,
    updateSubscriptionPlanByAdmin,
    deleteSubscriptionPlanByAdmin,
    toggleSubscriptionPlanStatusByAdmin,
    getSubscriptionCategories
} = require('../../../controllers/admin/others/AdminSubscription');

// Base URL: /admin/subscriptions
router.get('/categories', getSubscriptionCategories);
router.post('/create', protect('admin'), checkRoleAccess(15), createSubscriptionPlanByAdmin);
router.get('/list', protect('admin'), checkRoleAccess(15), getAllSubscriptionPlansByAdmin);
router.put('/update/:id', protect('admin'), checkRoleAccess(15), updateSubscriptionPlanByAdmin);
router.patch('/toggle-status/:id', protect('admin'), checkRoleAccess(15), toggleSubscriptionPlanStatusByAdmin);
router.delete('/delete/:id', protect('admin'), checkRoleAccess(15), deleteSubscriptionPlanByAdmin);

module.exports = router;