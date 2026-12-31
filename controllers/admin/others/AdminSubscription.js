// controllers/admin/others/AdminSubscription.js
const mongoose = require('mongoose');
const SubscriptionPlan = require('../../../models/SubscriptionPlan');
const SubscriptionCategory = require('../../../models/SubscriptionCategory');
const SubscriptionDisease = require('../../../models/SubscriptionDisease');

// 1. CREATE SUBSCRIPTION PLAN
const createSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const {
            categoryId,
            diseaseIds,
            name,
            validityInDays,
            price,
            description,
            features,
            benefits,
            termsAndConditions,
            isActive
        } = req.body;

        if (!categoryId || !name || !validityInDays || price === undefined) {
            return res.status(400).json({
                success: false,
                message: "categoryId, name, validityInDays, and price are required."
            });
        }

        if (!mongoose.Types.ObjectId.isValid(categoryId)) {
            return res.status(400).json({ success: false, message: "Invalid categoryId format." });
        }

        const categoryExists = await SubscriptionCategory.findById(categoryId).lean();
        if (!categoryExists) {
            return res.status(404).json({ success: false, message: "Subscription category not found." });
        }

        let parsedDiseaseIds = [];
        if (diseaseIds !== undefined && diseaseIds !== null) {
            const rawIds = typeof diseaseIds === 'string' ? JSON.parse(diseaseIds) : diseaseIds;
            if (Array.isArray(rawIds)) {
                parsedDiseaseIds = rawIds.filter(id => mongoose.Types.ObjectId.isValid(id));
            }
        }

        if (categoryExists.isDiseaseSpecific && parsedDiseaseIds.length > 0) {
            const validDiseaseCount = await SubscriptionDisease.countDocuments({
                _id: { $in: parsedDiseaseIds },
                categoryId
            });
            if (validDiseaseCount !== parsedDiseaseIds.length) {
                return res.status(400).json({
                    success: false,
                    message: "One or more diseaseIds are invalid or do not belong to the selected category."
                });
            }
        }

        const parsedBenefits = typeof benefits === 'string' ? JSON.parse(benefits) : (benefits || {});

        const newPlan = await SubscriptionPlan.create({
            categoryId,
            diseaseIds: categoryExists.isDiseaseSpecific ? parsedDiseaseIds : [],
            name: String(name).trim(),
            validityInDays: Number(validityInDays),
            price: Number(price),
            description: description || "",
            termsAndConditions: termsAndConditions || "",
            features: Array.isArray(features)
                ? features
                : (features ? String(features).split(',').map(f => f.trim()).filter(Boolean) : []),
            benefits: {
                unlimitedCodAccess: parsedBenefits.unlimitedCodAccess !== undefined
                    ? Boolean(parsedBenefits.unlimitedCodAccess)
                    : true,
                freeDoctorAppointmentsCount: Number(parsedBenefits.freeDoctorAppointmentsCount || 0),
                freeLabDeliveriesCount: Number(parsedBenefits.freeLabDeliveriesCount || 0),
                freePharmacyDeliveriesCount: Number(parsedBenefits.freePharmacyDeliveriesCount || 0),
                freeAmbulanceTripsCount: Number(parsedBenefits.freeAmbulanceTripsCount || 0)
            },
            isActive: isActive !== undefined ? Boolean(isActive) : true
        });

        const populatedPlan = await SubscriptionPlan.findById(newPlan._id)
            .populate('categoryId', 'name slug isDiseaseSpecific')
            .populate('diseaseIds', 'name slug');

        res.status(201).json({
            success: true,
            message: "Subscription plan created successfully.",
            data: populatedPlan
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET ALL SUBSCRIPTION PLANS (Admin View)
const getAllSubscriptionPlansByAdmin = async (req, res) => {
    try {
        const { categoryId, isActive } = req.query;
        const filter = {};
        if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) filter.categoryId = categoryId;
        if (isActive !== undefined) filter.isActive = isActive === 'true';

        const plans = await SubscriptionPlan.find(filter)
            .populate('categoryId', 'name slug isDiseaseSpecific')
            .populate('diseaseIds', 'name slug')
            .sort({ createdAt: -1 })
            .lean();

        res.status(200).json({ success: true, count: plans.length, data: plans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. UPDATE SUBSCRIPTION PLAN
const updateSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Plan ID format." });
        }

        const existingPlan = await SubscriptionPlan.findById(id);
        if (!existingPlan) {
            return res.status(404).json({ success: false, message: "Subscription plan not found." });
        }

        const {
            categoryId,
            diseaseIds,
            name,
            validityInDays,
            price,
            description,
            features,
            benefits,
            isActive,
            termsAndConditions
        } = req.body;

        const updateData = {};

        if (categoryId !== undefined) {
            if (!mongoose.Types.ObjectId.isValid(categoryId)) {
                return res.status(400).json({ success: false, message: "Invalid categoryId format." });
            }
            const cat = await SubscriptionCategory.findById(categoryId).lean();
            if (!cat) {
                return res.status(404).json({ success: false, message: "Subscription category not found." });
            }
            updateData.categoryId = categoryId;
            if (!cat.isDiseaseSpecific) {
                updateData.diseaseIds = [];
            }
        }

        if (diseaseIds !== undefined) {
            const rawIds = typeof diseaseIds === 'string' ? JSON.parse(diseaseIds) : diseaseIds;
            updateData.diseaseIds = Array.isArray(rawIds)
                ? rawIds.filter(dId => mongoose.Types.ObjectId.isValid(dId))
                : [];
        }

        if (name !== undefined) updateData.name = String(name).trim();
        if (validityInDays !== undefined) updateData.validityInDays = Number(validityInDays);
        if (price !== undefined) updateData.price = Number(price);
        if (description !== undefined) updateData.description = description;
        if (termsAndConditions !== undefined) updateData.termsAndConditions = termsAndConditions;
        if (isActive !== undefined) updateData.isActive = Boolean(isActive);

        if (features !== undefined) {
            updateData.features = Array.isArray(features)
                ? features
                : String(features).split(',').map(f => f.trim()).filter(Boolean);
        }

        if (benefits !== undefined) {
            const parsedBenefits = typeof benefits === 'string' ? JSON.parse(benefits) : benefits;
            const currentBenefits = existingPlan.benefits?.toObject ? existingPlan.benefits.toObject() : (existingPlan.benefits || {});
            updateData.benefits = {
                unlimitedCodAccess: parsedBenefits.unlimitedCodAccess !== undefined
                    ? Boolean(parsedBenefits.unlimitedCodAccess)
                    : (currentBenefits.unlimitedCodAccess ?? true),
                freeDoctorAppointmentsCount: parsedBenefits.freeDoctorAppointmentsCount !== undefined
                    ? Number(parsedBenefits.freeDoctorAppointmentsCount)
                    : (currentBenefits.freeDoctorAppointmentsCount || 0),
                freeLabDeliveriesCount: parsedBenefits.freeLabDeliveriesCount !== undefined
                    ? Number(parsedBenefits.freeLabDeliveriesCount)
                    : (currentBenefits.freeLabDeliveriesCount || 0),
                freePharmacyDeliveriesCount: parsedBenefits.freePharmacyDeliveriesCount !== undefined
                    ? Number(parsedBenefits.freePharmacyDeliveriesCount)
                    : (currentBenefits.freePharmacyDeliveriesCount || 0),
                freeAmbulanceTripsCount: parsedBenefits.freeAmbulanceTripsCount !== undefined
                    ? Number(parsedBenefits.freeAmbulanceTripsCount)
                    : (currentBenefits.freeAmbulanceTripsCount || 0)
            };
        }

        const updatedPlan = await SubscriptionPlan.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true }
        )
            .populate('categoryId', 'name slug isDiseaseSpecific')
            .populate('diseaseIds', 'name slug');

        res.json({ success: true, message: "Subscription plan updated.", data: updatedPlan });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 4. TOGGLE ACTIVE / INACTIVE STATUS
const toggleSubscriptionPlanStatusByAdmin = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Plan ID format." });
        }

        const plan = await SubscriptionPlan.findById(id);
        if (!plan) {
            return res.status(404).json({ success: false, message: "Subscription plan not found." });
        }

        if (req.body && req.body.isActive !== undefined) {
            plan.isActive = req.body.isActive === true || req.body.isActive === 'true';
        } else {
            plan.isActive = !plan.isActive;
        }

        await plan.save();

        return res.status(200).json({
            success: true,
            message: `Subscription plan '${plan.name}' is now ${plan.isActive ? 'Active' : 'Inactive'}.`,
            data: {
                _id: plan._id,
                name: plan.name,
                isActive: plan.isActive
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// 5. DELETE PLAN
const deleteSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Plan ID format." });
        }
        const deletedPlan = await SubscriptionPlan.findByIdAndDelete(id);
        if (!deletedPlan) return res.status(404).json({ success: false, message: "Plan not found." });
        res.json({ success: true, message: "Plan deleted successfully." });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 6. PUBLIC: GET SUBSCRIPTION CATEGORIES
// Endpoint: GET /admin/subscriptions/categories
const getSubscriptionCategories = async (req, res) => {
    try {
        const { isActive, isDiseaseSpecific, search, all } = req.query;

        const filter = {};

        // Default: Sirf active categories return karega (Admin ?all=true ya ?isActive=false bhej sakta hai)
        if (all !== 'true') {
            if (isActive !== undefined) {
                filter.isActive = isActive === 'true';
            } else {
                filter.isActive = true;
            }
        }

        if (isDiseaseSpecific !== undefined) {
            filter.isDiseaseSpecific = isDiseaseSpecific === 'true';
        }

        if (search && String(search).trim() !== '') {
            filter.name = { $regex: String(search).trim(), $options: 'i' };
        }

        const categories = await SubscriptionCategory.find(filter)
            .sort({ displayOrder: 1, createdAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            count: categories.length,
            data: categories
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};
module.exports = {
    createSubscriptionPlanByAdmin,
    getAllSubscriptionPlansByAdmin,
    updateSubscriptionPlanByAdmin,
    toggleSubscriptionPlanStatusByAdmin,
    deleteSubscriptionPlanByAdmin,
    getSubscriptionCategories
};