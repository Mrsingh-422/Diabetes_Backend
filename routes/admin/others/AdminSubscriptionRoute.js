const express = require('express');
const router = express.Router();
const { protect, checkRoleAccess } = require('../../../middleware/authMiddleware');
const { subscriptionPlanUpload } = require('../../../middleware/multer');
const {
    createSubscriptionCategoryByAdmin,
    getSubscriptionCategories,
    updateSubscriptionCategoryByAdmin,
    toggleSubscriptionCategoryStatusByAdmin,
    deleteSubscriptionCategoryByAdmin,

    createSubscriptionDiseaseByAdmin,
    getSubscriptionDiseases,
    updateSubscriptionDiseaseByAdmin,
    toggleSubscriptionDiseaseStatusByAdmin,
    deleteSubscriptionDiseaseByAdmin,

    createSubscriptionPlanByAdmin,
    getAllSubscriptionPlansByAdmin,
    updateSubscriptionPlanByAdmin,
    toggleSubscriptionPlanStatusByAdmin,
    deleteSubscriptionPlanByAdmin
} = require('../../../controllers/admin/others/AdminSubscription');

// Base URL: /admin/subscriptions

// --- Public Routes ---
router.get('/categories', getSubscriptionCategories);
router.get('/diseases', getSubscriptionDiseases);

// --- Admin Category CRUD ---
router.post('/categories/create', protect('admin'), checkRoleAccess(15), createSubscriptionCategoryByAdmin);
router.put('/categories/update/:id', protect('admin'), checkRoleAccess(15), updateSubscriptionCategoryByAdmin);
router.patch('/categories/toggle-status/:id', protect('admin'), checkRoleAccess(15), toggleSubscriptionCategoryStatusByAdmin);
router.delete('/categories/delete/:id', protect('admin'), checkRoleAccess(15), deleteSubscriptionCategoryByAdmin);

// --- Admin Disease CRUD ---
router.post('/diseases/create', protect('admin'), checkRoleAccess(15), createSubscriptionDiseaseByAdmin);
router.put('/diseases/update/:id', protect('admin'), checkRoleAccess(15), updateSubscriptionDiseaseByAdmin);
router.patch('/diseases/toggle-status/:id', protect('admin'), checkRoleAccess(15), toggleSubscriptionDiseaseStatusByAdmin);
router.delete('/diseases/delete/:id', protect('admin'), checkRoleAccess(15), deleteSubscriptionDiseaseByAdmin);

// --- Admin Plan CRUD (With planImage Upload) ---
router.post('/create', protect('admin'), checkRoleAccess(15), subscriptionPlanUpload, createSubscriptionPlanByAdmin);
router.get('/list', protect('admin'), checkRoleAccess(15), getAllSubscriptionPlansByAdmin);
router.put('/update/:id', protect('admin'), checkRoleAccess(15), subscriptionPlanUpload, updateSubscriptionPlanByAdmin);
router.patch('/toggle-status/:id', protect('admin'), checkRoleAccess(15), toggleSubscriptionPlanStatusByAdmin);
router.delete('/delete/:id', protect('admin'), checkRoleAccess(15), deleteSubscriptionPlanByAdmin);

module.exports = router;