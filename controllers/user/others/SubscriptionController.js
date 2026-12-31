// controllers/user/others/SubscriptionController.js
const mongoose = require('mongoose');
const moment = require('moment');
const SubscriptionPlan = require('../../../models/SubscriptionPlan');
const SubscriptionCategory = require('../../../models/SubscriptionCategory');
const UserSubscription = require('../../../models/UserSubscription');
const { createRazorpayOrder, verifyRazorpaySignature, fetchAndMapRazorpayPayment } = require('../../../utils/razorpay');

// 1. GET ALL ACTIVE PLANS
const getPlans = async (req, res) => {
    try {
        // 🔴 CHANGED: Support categoryId, diseaseId, and legacy ?type= (matched against Category name/slug)
        const { categoryId, diseaseId, type } = req.query;
        const query = { isActive: true };

        if (categoryId && mongoose.Types.ObjectId.isValid(categoryId)) {
            query.categoryId = categoryId;
        } else if (type && String(type).trim() !== '') {
            const cleanType = String(type).trim();
            const matchedCat = await SubscriptionCategory.findOne({
                $or: [
                    { name: new RegExp(`^${cleanType}$`, 'i') },
                    { slug: cleanType.toLowerCase() }
                ],
                isActive: true
            }).select('_id').lean();

            if (!matchedCat) {
                return res.json({ success: true, count: 0, data: [] });
            }
            query.categoryId = matchedCat._id;
        }

        if (diseaseId && mongoose.Types.ObjectId.isValid(diseaseId)) {
            query.diseaseIds = diseaseId;
        }

        // ✅ ADDED: Populate categoryId and diseaseIds for frontend display
        const plans = await SubscriptionPlan.find(query)
            .populate('categoryId', 'name slug isDiseaseSpecific iconImage')
            .populate('diseaseIds', 'name slug iconImage')
            .sort({ price: 1 })
            .lean();

        res.json({ success: true, count: plans.length, data: plans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. INITIATE PURCHASE (Generate Razorpay Order)
const purchaseSubscription = async (req, res) => {
    try {
        const { planId } = req.body;
        const userId = req.user.id;

        if (!planId || !mongoose.Types.ObjectId.isValid(planId)) {
            return res.status(400).json({
                success: false,
                message: "Valid planId is required."
            });
        }

        const plan = await SubscriptionPlan.findById(planId)
            .populate('categoryId', 'name slug isDiseaseSpecific')
            .populate('diseaseIds', 'name slug');

        if (!plan || !plan.isActive) {
            return res.status(404).json({
                success: false,
                message: "Subscription plan not found or inactive."
            });
        }

        // Check if user already has an active non-expired subscription
        const existingActive = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        });

        if (existingActive) {
            return res.status(400).json({
                success: false,
                message: "You already have an active subscription."
            });
        }

        const startDate = new Date();
        const endDate = moment(startDate).add(plan.validityInDays, 'days').toDate();

        // Synced benefits (Without Nurse)
        const mappedBenefits = {
            freeDoctorAppointmentsCount: Number(plan.benefits?.freeDoctorAppointmentsCount || 0),
            freeLabDeliveriesCount: Number(plan.benefits?.freeLabDeliveriesCount || 0),
            freePharmacyDeliveriesCount: Number(plan.benefits?.freePharmacyDeliveriesCount || 0),
            freeAmbulanceTripsCount: Number(plan.benefits?.freeAmbulanceTripsCount || 0)
        };

        // Handle Free Plan (price <= 0) directly without Razorpay
        if (Number(plan.price) <= 0) {
            const freeSubscription = await UserSubscription.create({
                userId,
                planId,
                startDate,
                endDate,
                remainingBenefits: mappedBenefits,
                status: 'Active',
                paymentStatus: 'Paid',
                razorpayOrderId: `FREE-${Date.now().toString().slice(-6)}`
            });

            return res.status(201).json({
                success: true,
                isFreePlan: true,
                message: "Free subscription plan activated successfully!",
                subscriptionId: freeSubscription._id,
                data: freeSubscription
            });
        }

        const tempOrderId = `SUB-${Date.now().toString().slice(-6)}`;
        const rzpOrder = await createRazorpayOrder(plan.price, `receipt_${tempOrderId}`);

        const draftSubscription = await UserSubscription.create({
            userId,
            planId,
            startDate,
            endDate,
            remainingBenefits: mappedBenefits,
            status: 'Pending',
            paymentStatus: 'Pending',
            razorpayOrderId: rzpOrder.id
        });

        return res.status(201).json({
            success: true,
            key_id: process.env.RAZORPAY_KEY_ID,
            amount: rzpOrder.amount, // in paise
            razorpayOrderId: rzpOrder.id,
            subscriptionId: draftSubscription._id,
            planDetails: {
                name: plan.name,
                category: plan.categoryId || null,
                diseases: plan.diseaseIds || [],
                price: plan.price,
                validityInDays: plan.validityInDays,
                unlimitedCodAccess: plan.benefits?.unlimitedCodAccess ?? true,
                termsAndConditions: plan.termsAndConditions
            }
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// 3. VERIFY PAYMENT & ACTIVATE
const verifySubscriptionPayment = async (req, res) => {
    try {
        const userId = req.user.id;
        // 🔴 CHANGED: Support both camelCase & snake_case Razorpay keys
        const subscriptionId = req.body.subscriptionId;
        const razorpayOrderId = req.body.razorpayOrderId || req.body.razorpay_order_id;
        const razorpayPaymentId = req.body.razorpayPaymentId || req.body.razorpay_payment_id;
        const razorpaySignature = req.body.razorpaySignature || req.body.razorpay_signature;

        if (!subscriptionId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
            return res.status(400).json({ success: false, message: "Missing payment tokens." });
        }

        if (!mongoose.Types.ObjectId.isValid(subscriptionId)) {
            return res.status(400).json({ success: false, message: "Invalid subscriptionId format." });
        }

        // ✅ ADDED: Verify ownership, orderId match, and prevent duplicate activation
        const existingSub = await UserSubscription.findOne({ _id: subscriptionId, userId })
            .populate('planId');

        if (!existingSub) {
            return res.status(404).json({ success: false, message: "Subscription not found." });
        }

        if (existingSub.status === 'Active' && existingSub.paymentStatus === 'Paid') {
            return res.status(400).json({ success: false, message: "Subscription is already active and paid." });
        }

        if (existingSub.razorpayOrderId && existingSub.razorpayOrderId !== razorpayOrderId) {
            return res.status(400).json({ success: false, message: "Order ID mismatch for this subscription." });
        }

        const isVerified = verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
        if (!isVerified) {
            return res.status(400).json({ success: false, message: "Signature verification failed." });
        }

        let rzpDetails = await fetchAndMapRazorpayPayment(razorpayPaymentId, razorpaySignature);
        if (!rzpDetails) {
            rzpDetails = {
                razorpayPaymentId,
                razorpayOrderId,
                razorpaySignature,
                method: 'Online',
                amount: Number(existingSub.planId?.price || 0),
                currency: 'INR',
                status: 'captured',
                paidAt: new Date()
            };
        }

        // ✅ ADDED: Set fresh startDate & endDate from exact activation time
        const startDate = new Date();
        const validityDays = Number(existingSub.planId?.validityInDays || 30);
        const endDate = moment(startDate).add(validityDays, 'days').toDate();

        const subscription = await UserSubscription.findOneAndUpdate(
            { _id: subscriptionId, userId },
            {
                $set: {
                    startDate,
                    endDate,
                    status: 'Active',
                    paymentStatus: 'Paid',
                    razorpayPaymentId,
                    razorpaySignature,
                    paymentDetails: rzpDetails
                }
            },
            { new: true }
        ).populate({
            path: 'planId',
            populate: [
                { path: 'categoryId', select: 'name slug isDiseaseSpecific' },
                { path: 'diseaseIds', select: 'name slug' }
            ]
        });

        res.json({
            success: true,
            message: "Subscription activated successfully!",
            data: subscription
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 4. GET ACTIVE SUBSCRIPTION STATUS
const getMyActiveSubscription = async (req, res) => {
    try {
        const activeSub = await UserSubscription.findOne({
            userId: req.user.id,
            status: 'Active',
            endDate: { $gt: new Date() }
        }).populate({
            path: 'planId',
            populate: [
                { path: 'categoryId', select: 'name slug isDiseaseSpecific iconImage' },
                { path: 'diseaseIds', select: 'name slug iconImage' }
            ]
        });

        if (!activeSub) {
            return res.json({ success: true, hasActivePlan: false, data: null });
        }

        res.json({
            success: true,
            hasActivePlan: true,
            data: activeSub
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    getPlans,
    purchaseSubscription,
    verifySubscriptionPayment,
    getMyActiveSubscription
};