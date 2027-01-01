const mongoose = require('mongoose');
const SubscriptionPlan = require('../../../models/SubscriptionPlan');
const SubscriptionCategory = require('../../../models/SubscriptionCategory');
const SubscriptionDisease = require('../../../models/SubscriptionDisease');
const { deleteFile } = require('../../../utils/fileHandler');

const makeSlug = (str) =>
    String(str)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');

const safeParseJson = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    if (typeof val === 'object') return val;
    if (typeof val === 'string') {
        try {
            return JSON.parse(val);
        } catch (e) {
            return fallback;
        }
    }
    return fallback;
};

const parseFeaturesArray = (val) => {
    if (Array.isArray(val)) return val.map(f => String(f).trim()).filter(Boolean);
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed.map(f => String(f).trim()).filter(Boolean);
            } catch (e) {}
        }
        return trimmed.split(',').map(f => f.trim()).filter(Boolean);
    }
    return [];
};

const removeLocalPlanImage = (imagePath) => {
    if (!imagePath || typeof imagePath !== 'string') return;
    if (imagePath.startsWith('/uploads/')) {
        deleteFile(`public${imagePath}`);
    } else {
        deleteFile(imagePath);
    }
};

// ==========================================
// 1. SUBSCRIPTION CATEGORY CRUD (Sirf name, description, isActive)
// ==========================================

const createSubscriptionCategoryByAdmin = async (req, res) => {
    try {
        const { name, description, isActive } = req.body;

        if (!name || String(name).trim() === '') {
            return res.status(400).json({ success: false, message: "Category name is required." });
        }

        const cleanName = String(name).trim();
        const exists = await SubscriptionCategory.findOne({ name: new RegExp(`^${cleanName}$`, 'i') });
        if (exists) {
            return res.status(400).json({ success: false, message: `Category '${cleanName}' already exists.` });
        }

        const newCategory = await SubscriptionCategory.create({
            name: cleanName,
            description: description || "",
            isActive: isActive !== undefined ? Boolean(isActive === true || isActive === 'true') : true
        });

        return res.status(201).json({
            success: true,
            message: "Subscription category created successfully.",
            data: newCategory
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "Category name already exists." });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getSubscriptionCategories = async (req, res) => {
    try {
        const { isActive, search, all } = req.query;
        const filter = {};

        if (all !== 'true') {
            if (isActive !== undefined) {
                filter.isActive = isActive === 'true';
            } else {
                filter.isActive = true;
            }
        }

        if (search && String(search).trim() !== '') {
            filter.name = { $regex: String(search).trim(), $options: 'i' };
        }

        const categories = await SubscriptionCategory.find(filter)
            .select('name description isActive createdAt updatedAt')
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            count: categories.length,
            data: categories
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateSubscriptionCategoryByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Category ID format." });
        }

        const { name, description, isActive } = req.body;
        const updateData = {};

        if (name !== undefined) {
            const cleanName = String(name).trim();
            if (!cleanName) {
                return res.status(400).json({ success: false, message: "Category name cannot be empty." });
            }
            const duplicate = await SubscriptionCategory.findOne({
                _id: { $ne: id },
                name: new RegExp(`^${cleanName}$`, 'i')
            });
            if (duplicate) {
                return res.status(400).json({ success: false, message: `Category '${cleanName}' already exists.` });
            }
            updateData.name = cleanName;
        }

        if (description !== undefined) updateData.description = description;
        if (isActive !== undefined) updateData.isActive = Boolean(isActive === true || isActive === 'true');

        const updatedCategory = await SubscriptionCategory.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true }
        ).select('name description isActive createdAt updatedAt');

        if (!updatedCategory) {
            return res.status(404).json({ success: false, message: "Subscription category not found." });
        }

        return res.status(200).json({
            success: true,
            message: "Subscription category updated successfully.",
            data: updatedCategory
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "Category name already exists." });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const toggleSubscriptionCategoryStatusByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Category ID format." });
        }

        const category = await SubscriptionCategory.findById(id);
        if (!category) {
            return res.status(404).json({ success: false, message: "Subscription category not found." });
        }

        if (req.body && req.body.isActive !== undefined) {
            category.isActive = req.body.isActive === true || req.body.isActive === 'true';
        } else {
            category.isActive = !category.isActive;
        }

        await category.save();

        return res.status(200).json({
            success: true,
            message: `Category '${category.name}' is now ${category.isActive ? 'Active' : 'Inactive'}.`,
            data: {
                _id: category._id,
                name: category.name,
                isActive: category.isActive
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteSubscriptionCategoryByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Category ID format." });
        }

        const [linkedDiseases, linkedPlans] = await Promise.all([
            SubscriptionDisease.countDocuments({ categoryId: id }),
            SubscriptionPlan.countDocuments({ categoryId: id })
        ]);

        if (linkedDiseases > 0 || linkedPlans > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete category. It is linked to ${linkedDiseases} disease(s) and ${linkedPlans} plan(s).`
            });
        }

        const deleted = await SubscriptionCategory.findByIdAndDelete(id);
        if (!deleted) {
            return res.status(404).json({ success: false, message: "Subscription category not found." });
        }

        return res.status(200).json({
            success: true,
            message: "Subscription category deleted successfully."
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 2. SUBSCRIPTION DISEASE CRUD
// ==========================================

const createSubscriptionDiseaseByAdmin = async (req, res) => {
    try {
        const { categoryId, name, description, iconImage, isActive } = req.body;

        if (!categoryId || !name || String(name).trim() === '') {
            return res.status(400).json({
                success: false,
                message: "categoryId and disease name are required."
            });
        }

        if (!mongoose.Types.ObjectId.isValid(categoryId)) {
            return res.status(400).json({ success: false, message: "Invalid categoryId format." });
        }

        const categoryExists = await SubscriptionCategory.findById(categoryId).lean();
        if (!categoryExists) {
            return res.status(404).json({ success: false, message: "Parent subscription category not found." });
        }

        const cleanName = String(name).trim();
        const duplicate = await SubscriptionDisease.findOne({
            categoryId,
            name: new RegExp(`^${cleanName}$`, 'i')
        });
        if (duplicate) {
            return res.status(400).json({
                success: false,
                message: `Disease '${cleanName}' already exists under this category.`
            });
        }

        const newDisease = await SubscriptionDisease.create({
            categoryId,
            name: cleanName,
            slug: makeSlug(cleanName),
            description: description || "",
            iconImage: iconImage || null,
            isActive: isActive !== undefined ? Boolean(isActive === true || isActive === 'true') : true
        });

        const populated = await SubscriptionDisease.findById(newDisease._id)
            .populate('categoryId', 'name description');

        return res.status(201).json({
            success: true,
            message: "Subscription disease created successfully.",
            data: populated
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({
                success: false,
                message: "Disease already exists under this category."
            });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getSubscriptionDiseases = async (req, res) => {
    try {
        const { categoryId, isActive, search, all } = req.query;
        const filter = {};

        if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
            filter.categoryId = categoryId;
        }

        if (all !== 'true') {
            if (isActive !== undefined) {
                filter.isActive = isActive === 'true';
            } else {
                filter.isActive = true;
            }
        }

        if (search && String(search).trim() !== '') {
            filter.name = { $regex: String(search).trim(), $options: 'i' };
        }

        const diseases = await SubscriptionDisease.find(filter)
            .populate('categoryId', 'name description')
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            count: diseases.length,
            data: diseases
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateSubscriptionDiseaseByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Disease ID format." });
        }

        const existingDisease = await SubscriptionDisease.findById(id);
        if (!existingDisease) {
            return res.status(404).json({ success: false, message: "Subscription disease not found." });
        }

        const { categoryId, name, description, iconImage, isActive } = req.body;
        const updateData = {};

        let targetCategoryId = existingDisease.categoryId;
        if (categoryId !== undefined) {
            if (!mongoose.Types.ObjectId.isValid(categoryId)) {
                return res.status(400).json({ success: false, message: "Invalid categoryId format." });
            }
            const catExists = await SubscriptionCategory.findById(categoryId).lean();
            if (!catExists) {
                return res.status(404).json({ success: false, message: "Parent subscription category not found." });
            }
            updateData.categoryId = categoryId;
            targetCategoryId = categoryId;
        }

        if (name !== undefined) {
            const cleanName = String(name).trim();
            if (!cleanName) {
                return res.status(400).json({ success: false, message: "Disease name cannot be empty." });
            }
            const duplicate = await SubscriptionDisease.findOne({
                _id: { $ne: id },
                categoryId: targetCategoryId,
                name: new RegExp(`^${cleanName}$`, 'i')
            });
            if (duplicate) {
                return res.status(400).json({
                    success: false,
                    message: `Disease '${cleanName}' already exists under this category.`
                });
            }
            updateData.name = cleanName;
            updateData.slug = makeSlug(cleanName);
        }

        if (description !== undefined) updateData.description = description;
        if (iconImage !== undefined) updateData.iconImage = iconImage;
        if (isActive !== undefined) updateData.isActive = Boolean(isActive === true || isActive === 'true');

        const updatedDisease = await SubscriptionDisease.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true }
        ).populate('categoryId', 'name description');

        return res.status(200).json({
            success: true,
            message: "Subscription disease updated successfully.",
            data: updatedDisease
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({
                success: false,
                message: "Disease already exists under this category."
            });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const toggleSubscriptionDiseaseStatusByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Disease ID format." });
        }

        const disease = await SubscriptionDisease.findById(id);
        if (!disease) {
            return res.status(404).json({ success: false, message: "Subscription disease not found." });
        }

        if (req.body && req.body.isActive !== undefined) {
            disease.isActive = req.body.isActive === true || req.body.isActive === 'true';
        } else {
            disease.isActive = !disease.isActive;
        }

        await disease.save();

        return res.status(200).json({
            success: true,
            message: `Disease '${disease.name}' is now ${disease.isActive ? 'Active' : 'Inactive'}.`,
            data: {
                _id: disease._id,
                name: disease.name,
                isActive: disease.isActive
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteSubscriptionDiseaseByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Disease ID format." });
        }

        const deleted = await SubscriptionDisease.findByIdAndDelete(id);
        if (!deleted) {
            return res.status(404).json({ success: false, message: "Subscription disease not found." });
        }

        await SubscriptionPlan.updateMany(
            { diseaseIds: id },
            { $pull: { diseaseIds: id } }
        );

        return res.status(200).json({
            success: true,
            message: "Subscription disease deleted successfully."
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 3. SUBSCRIPTION PLAN CRUD (With planImage + freeDiabetecCoachCount)
// ==========================================

const clampPercent = (val) => Math.min(100, Math.max(0, Number(val) || 0));
const createSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const {
            categoryId,
            diseaseIds,
            name,
            planImage,
            validityInDays,
            price,
            description,
            features,
            benefits,
            discountPercentages,
            termsAndConditions,
            isActive
        } = req.body;

        if (!categoryId || !name || !validityInDays || price === undefined) {
            if (req.file) deleteFile(req.file.path);
            return res.status(400).json({
                success: false,
                message: "categoryId, name, validityInDays, and price are required."
            });
        }

        if (!mongoose.Types.ObjectId.isValid(categoryId)) {
            if (req.file) deleteFile(req.file.path);
            return res.status(400).json({ success: false, message: "Invalid categoryId format." });
        }

        const categoryExists = await SubscriptionCategory.findById(categoryId).lean();
        if (!categoryExists) {
            if (req.file) deleteFile(req.file.path);
            return res.status(404).json({ success: false, message: "Subscription category not found." });
        }

        let parsedDiseaseIds = [];
        const rawIds = safeParseJson(diseaseIds, []);
        if (Array.isArray(rawIds)) {
            parsedDiseaseIds = rawIds.filter(id => mongoose.Types.ObjectId.isValid(id));
        }

        if (parsedDiseaseIds.length > 0) {
            const validDiseaseCount = await SubscriptionDisease.countDocuments({
                _id: { $in: parsedDiseaseIds },
                categoryId
            });
            if (validDiseaseCount !== parsedDiseaseIds.length) {
                if (req.file) deleteFile(req.file.path);
                return res.status(400).json({
                    success: false,
                    message: "One or more diseaseIds are invalid or do not belong to the selected category."
                });
            }
        }

        const parsedBenefits = safeParseJson(benefits, {});
        const parsedDiscounts = safeParseJson(discountPercentages, {});

        const resolvedPlanImage = req.file
            ? `/uploads/subscriptions/${req.file.filename}`
            : (planImage ? String(planImage).trim() : null);

        const newPlan = await SubscriptionPlan.create({
            categoryId,
            diseaseIds: parsedDiseaseIds,
            name: String(name).trim(),
            planImage: resolvedPlanImage,
            validityInDays: Number(validityInDays),
            price: Number(price),
            description: description || "",
            termsAndConditions: termsAndConditions || "",
            features: parseFeaturesArray(features),
            benefits: {
                unlimitedCodAccess: parsedBenefits.unlimitedCodAccess !== undefined
                    ? (parsedBenefits.unlimitedCodAccess === true || parsedBenefits.unlimitedCodAccess === 'true')
                    : true,
                freeDoctorAppointmentsCount: Number(parsedBenefits.freeDoctorAppointmentsCount || 0),
                freeClinicOOPDVisitCount: Number(parsedBenefits.freeClinicOOPDVisitCount || 0),
                freeLabDeliveriesCount: Number(parsedBenefits.freeLabDeliveriesCount || 0),
                freePharmacyDeliveriesCount: Number(parsedBenefits.freePharmacyDeliveriesCount || 0),
                freeAmbulanceTripsCount: Number(parsedBenefits.freeAmbulanceTripsCount || 0),
                freeDiabetecCoachCount: Number(parsedBenefits.freeDiabetecCoachCount || 0)
            },
            // ✅ ADDED: Service-Wise Percentage Discounts
            discountPercentages: {
                doctorAppointment: clampPercent(parsedDiscounts.doctorAppointment),
                clinicOpd: clampPercent(parsedDiscounts.clinicOpd),
                labTest: clampPercent(parsedDiscounts.labTest),
                labDelivery: clampPercent(parsedDiscounts.labDelivery),
                pharmacy: clampPercent(parsedDiscounts.pharmacy),
                food: clampPercent(parsedDiscounts.food),
                ambulance: clampPercent(parsedDiscounts.ambulance),
                diabeticCoach: clampPercent(parsedDiscounts.diabeticCoach)
            },
            isActive: isActive !== undefined ? Boolean(isActive === true || isActive === 'true') : true
        });

        const populatedPlan = await SubscriptionPlan.findById(newPlan._id)
            .populate('categoryId', 'name description')
            .populate('diseaseIds', 'name slug');

        res.status(201).json({
            success: true,
            message: "Subscription plan created successfully.",
            data: populatedPlan
        });
    } catch (error) {
        if (req.file) deleteFile(req.file.path);
        res.status(500).json({ success: false, message: error.message });
    }
};

const updateSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            if (req.file) deleteFile(req.file.path);
            return res.status(400).json({ success: false, message: "Invalid Plan ID format." });
        }

        const existingPlan = await SubscriptionPlan.findById(id);
        if (!existingPlan) {
            if (req.file) deleteFile(req.file.path);
            return res.status(404).json({ success: false, message: "Subscription plan not found." });
        }

        const {
            categoryId,
            diseaseIds,
            name,
            planImage,
            validityInDays,
            price,
            description,
            features,
            benefits,
            discountPercentages,
            isActive,
            termsAndConditions
        } = req.body;

        const updateData = {};

        if (categoryId !== undefined) {
            if (!mongoose.Types.ObjectId.isValid(categoryId)) {
                if (req.file) deleteFile(req.file.path);
                return res.status(400).json({ success: false, message: "Invalid categoryId format." });
            }
            const cat = await SubscriptionCategory.findById(categoryId).lean();
            if (!cat) {
                if (req.file) deleteFile(req.file.path);
                return res.status(404).json({ success: false, message: "Subscription category not found." });
            }
            updateData.categoryId = categoryId;
        }

        if (diseaseIds !== undefined) {
            const rawIds = safeParseJson(diseaseIds, []);
            updateData.diseaseIds = Array.isArray(rawIds)
                ? rawIds.filter(dId => mongoose.Types.ObjectId.isValid(dId))
                : [];
        }

        if (req.file) {
            if (existingPlan.planImage) removeLocalPlanImage(existingPlan.planImage);
            updateData.planImage = `/uploads/subscriptions/${req.file.filename}`;
        } else if (planImage !== undefined) {
            updateData.planImage = planImage || null;
        }

        if (name !== undefined) updateData.name = String(name).trim();
        if (validityInDays !== undefined) updateData.validityInDays = Number(validityInDays);
        if (price !== undefined) updateData.price = Number(price);
        if (description !== undefined) updateData.description = description;
        if (termsAndConditions !== undefined) updateData.termsAndConditions = termsAndConditions;
        if (isActive !== undefined) updateData.isActive = Boolean(isActive === true || isActive === 'true');

        if (features !== undefined) {
            updateData.features = parseFeaturesArray(features);
        }

        if (benefits !== undefined) {
            const parsedBenefits = safeParseJson(benefits, {});
            const currentBenefits = existingPlan.benefits?.toObject ? existingPlan.benefits.toObject() : (existingPlan.benefits || {});
            updateData.benefits = {
                unlimitedCodAccess: parsedBenefits.unlimitedCodAccess !== undefined
                    ? (parsedBenefits.unlimitedCodAccess === true || parsedBenefits.unlimitedCodAccess === 'true')
                    : (currentBenefits.unlimitedCodAccess ?? true),
                freeDoctorAppointmentsCount: parsedBenefits.freeDoctorAppointmentsCount !== undefined
                    ? Number(parsedBenefits.freeDoctorAppointmentsCount)
                    : (currentBenefits.freeDoctorAppointmentsCount || 0),
                freeClinicOOPDVisitCount: parsedBenefits.freeClinicOOPDVisitCount !== undefined
                    ? Number(parsedBenefits.freeClinicOOPDVisitCount)
                    : (currentBenefits.freeClinicOOPDVisitCount || 0),
                freeLabDeliveriesCount: parsedBenefits.freeLabDeliveriesCount !== undefined
                    ? Number(parsedBenefits.freeLabDeliveriesCount)
                    : (currentBenefits.freeLabDeliveriesCount || 0),
                freePharmacyDeliveriesCount: parsedBenefits.freePharmacyDeliveriesCount !== undefined
                    ? Number(parsedBenefits.freePharmacyDeliveriesCount)
                    : (currentBenefits.freePharmacyDeliveriesCount || 0),
                freeAmbulanceTripsCount: parsedBenefits.freeAmbulanceTripsCount !== undefined
                    ? Number(parsedBenefits.freeAmbulanceTripsCount)
                    : (currentBenefits.freeAmbulanceTripsCount || 0),
                freeDiabetecCoachCount: parsedBenefits.freeDiabetecCoachCount !== undefined
                    ? Number(parsedBenefits.freeDiabetecCoachCount)
                    : (currentBenefits.freeDiabetecCoachCount || 0)
            };
        }

        // ✅ ADDED: Partial update for discountPercentages
        if (discountPercentages !== undefined) {
            const parsedDiscounts = safeParseJson(discountPercentages, {});
            const currentDiscounts = existingPlan.discountPercentages?.toObject
                ? existingPlan.discountPercentages.toObject()
                : (existingPlan.discountPercentages || {});

            updateData.discountPercentages = {
                doctorAppointment: parsedDiscounts.doctorAppointment !== undefined
                    ? clampPercent(parsedDiscounts.doctorAppointment)
                    : (currentDiscounts.doctorAppointment || 0),
                clinicOpd: parsedDiscounts.clinicOpd !== undefined
                    ? clampPercent(parsedDiscounts.clinicOpd)
                    : (currentDiscounts.clinicOpd || 0),
                labTest: parsedDiscounts.labTest !== undefined
                    ? clampPercent(parsedDiscounts.labTest)
                    : (currentDiscounts.labTest || 0),
                labDelivery: parsedDiscounts.labDelivery !== undefined
                    ? clampPercent(parsedDiscounts.labDelivery)
                    : (currentDiscounts.labDelivery || 0),
                pharmacy: parsedDiscounts.pharmacy !== undefined
                    ? clampPercent(parsedDiscounts.pharmacy)
                    : (currentDiscounts.pharmacy || 0),
                food: parsedDiscounts.food !== undefined
                    ? clampPercent(parsedDiscounts.food)
                    : (currentDiscounts.food || 0),
                ambulance: parsedDiscounts.ambulance !== undefined
                    ? clampPercent(parsedDiscounts.ambulance)
                    : (currentDiscounts.ambulance || 0),
                diabeticCoach: parsedDiscounts.diabeticCoach !== undefined
                    ? clampPercent(parsedDiscounts.diabeticCoach)
                    : (currentDiscounts.diabeticCoach || 0)
            };
        }

        const updatedPlan = await SubscriptionPlan.findByIdAndUpdate(
            id,
            { $set: updateData },
            { new: true }
        )
            .populate('categoryId', 'name description')
            .populate('diseaseIds', 'name slug');

        res.json({ success: true, message: "Subscription plan updated.", data: updatedPlan });
    } catch (error) {
        if (req.file) deleteFile(req.file.path);
        res.status(500).json({ success: false, message: error.message });
    }
};

const getAllSubscriptionPlansByAdmin = async (req, res) => {
    try {
        const { categoryId, isActive } = req.query;
        const filter = {};
        if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) filter.categoryId = categoryId;
        if (isActive !== undefined) filter.isActive = isActive === 'true';

        const plans = await SubscriptionPlan.find(filter)
            .populate('categoryId', 'name description')
            .populate('diseaseIds', 'name slug')
            .sort({ createdAt: -1 })
            .lean();

        // Ensure all benefit & percentage keys are always present (even for older DB records)
        const formattedPlans = plans.map((plan) => ({
            ...plan,
            planImage: plan.planImage || null,
            benefits: {
                unlimitedCodAccess: plan.benefits?.unlimitedCodAccess ?? true,
                freeDoctorAppointmentsCount: plan.benefits?.freeDoctorAppointmentsCount ?? 0,
                freeClinicOOPDVisitCount: plan.benefits?.freeClinicOOPDVisitCount ?? 0,
                freeLabDeliveriesCount: plan.benefits?.freeLabDeliveriesCount ?? 0,
                freePharmacyDeliveriesCount: plan.benefits?.freePharmacyDeliveriesCount ?? 0,
                freeAmbulanceTripsCount: plan.benefits?.freeAmbulanceTripsCount ?? 0,
                freeDiabetecCoachCount: plan.benefits?.freeDiabetecCoachCount ?? 0
            },
            discountPercentages: {
                doctorAppointment: plan.discountPercentages?.doctorAppointment ?? 0,
                clinicOpd: plan.discountPercentages?.clinicOpd ?? 0,
                labTest: plan.discountPercentages?.labTest ?? 0,
                labDelivery: plan.discountPercentages?.labDelivery ?? 0,
                pharmacy: plan.discountPercentages?.pharmacy ?? 0,
                food: plan.discountPercentages?.food ?? 0,
                ambulance: plan.discountPercentages?.ambulance ?? 0,
                diabeticCoach: plan.discountPercentages?.diabeticCoach ?? 0
            }
        }));

        res.status(200).json({ success: true, count: formattedPlans.length, data: formattedPlans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};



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

const deleteSubscriptionPlanByAdmin = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid Plan ID format." });
        }
        const deletedPlan = await SubscriptionPlan.findByIdAndDelete(id);
        if (!deletedPlan) return res.status(404).json({ success: false, message: "Plan not found." });

        if (deletedPlan.planImage) {
            removeLocalPlanImage(deletedPlan.planImage);
        }

        res.json({ success: true, message: "Plan deleted successfully." });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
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
};