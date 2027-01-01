const UserSubscription = require('../models/UserSubscription');

const clampPercent = (val) => Math.min(100, Math.max(0, Number(val) || 0));

/**
 * 1. Free Quota Check (Priority 1)
 */
const checkAndApplyBenefit = async (userId, benefitField, originalAmount) => {
    try {
        if (!userId) {
            return {
                amount: originalAmount,
                isApplied: false,
                hasActiveSubscription: false,
                isBenefitExhausted: false,
                remainingCount: 0,
                planName: ""
            };
        }

        const activeSub = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        }).populate('planId', 'name');

        if (!activeSub) {
            return {
                amount: originalAmount,
                isApplied: false,
                hasActiveSubscription: false,
                isBenefitExhausted: false,
                remainingCount: 0,
                planName: ""
            };
        }

        const remainingCount = Number(activeSub.remainingBenefits?.[benefitField] || 0);
        const planName = activeSub.planId?.name || "Active Plan";

        if (remainingCount > 0) {
            return {
                amount: 0,
                isApplied: true,
                subId: activeSub._id,
                hasActiveSubscription: true,
                isBenefitExhausted: false,
                remainingCount,
                planName
            };
        }

        return {
            amount: originalAmount,
            isApplied: false,
            subId: activeSub._id,
            hasActiveSubscription: true,
            isBenefitExhausted: true,
            remainingCount: 0,
            planName,
            exhaustedMessage: "Your subscription free quota has been exhausted. Percentage/standard rates applied."
        };
    } catch (error) {
        console.error(`Benefit evaluation error for ${benefitField}:`, error);
        return {
            amount: originalAmount,
            isApplied: false,
            hasActiveSubscription: false,
            isBenefitExhausted: false,
            remainingCount: 0,
            planName: ""
        };
    }
};

/**
 * 2. ✅ NEW: Service-Wise Percentage Discount Calculator
 * serviceKey: 'doctorAppointment' | 'clinicOpd' | 'labTest' | 'labDelivery' | 'pharmacy' | 'food' | 'ambulance' | 'diabeticCoach'
 */
const checkAndApplyServiceDiscount = async (userId, serviceKey, originalAmount) => {
    const cleanOriginal = Math.max(0, Number(originalAmount) || 0);

    try {
        if (!userId || cleanOriginal <= 0 || !serviceKey) {
            return {
                hasActiveSubscription: false,
                isDiscountApplied: false,
                discountPercent: 0,
                discountAmount: 0,
                finalAmount: cleanOriginal,
                subscriptionId: null,
                planName: ""
            };
        }

        const activeSub = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        }).populate('planId', 'name discountPercentages');

        if (!activeSub) {
            return {
                hasActiveSubscription: false,
                isDiscountApplied: false,
                discountPercent: 0,
                discountAmount: 0,
                finalAmount: cleanOriginal,
                subscriptionId: null,
                planName: ""
            };
        }

        const rawPercent =
            activeSub.discountPercentages?.[serviceKey] !== undefined
                ? activeSub.discountPercentages[serviceKey]
                : (activeSub.planId?.discountPercentages?.[serviceKey] || 0);

        const discountPercent = clampPercent(rawPercent);

        if (discountPercent <= 0) {
            return {
                hasActiveSubscription: true,
                isDiscountApplied: false,
                discountPercent: 0,
                discountAmount: 0,
                finalAmount: cleanOriginal,
                subscriptionId: activeSub._id,
                planName: activeSub.planId?.name || "Active Plan"
            };
        }

        const discountAmount = Math.min(
            cleanOriginal,
            Math.round((cleanOriginal * discountPercent) / 100)
        );
        const finalAmount = Math.max(0, cleanOriginal - discountAmount);

        return {
            hasActiveSubscription: true,
            isDiscountApplied: discountAmount > 0,
            discountPercent,
            discountAmount,
            finalAmount,
            subscriptionId: activeSub._id,
            planName: activeSub.planId?.name || "Active Plan"
        };
    } catch (error) {
        console.error(`Service discount evaluation error for ${serviceKey}:`, error);
        return {
            hasActiveSubscription: false,
            isDiscountApplied: false,
            discountPercent: 0,
            discountAmount: 0,
            finalAmount: cleanOriginal,
            subscriptionId: null,
            planName: ""
        };
    }
};

/**
 * 3. Decrements Free Count by 1
 */
const deductBenefitCount = async (userId, benefitField) => {
    try {
        if (!userId) return false;

        const activeSub = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        });

        if (activeSub && activeSub.remainingBenefits[benefitField] > 0) {
            activeSub.remainingBenefits[benefitField] -= 1;
            await activeSub.save();
            return true;
        }
        return false;
    } catch (error) {
        console.error(`Benefit decrement error for ${benefitField}:`, error);
        return false;
    }
};

/**
 * 4. Refunds Free Count by 1 on Cancellation
 */
const refundBenefitCount = async (userId, benefitField) => {
    try {
        if (!userId) return false;

        const activeSub = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        });

        if (activeSub) {
            activeSub.remainingBenefits[benefitField] += 1;
            await activeSub.save();
            return true;
        }
        return false;
    } catch (error) {
        console.error(`Benefit refund error for ${benefitField}:`, error);
        return false;
    }
};

const getActiveSubscriptionMetadata = async (userId) => {
    try {
        if (!userId) return null;

        const activeSub = await UserSubscription.findOne({
            userId,
            status: 'Active',
            endDate: { $gt: new Date() }
        }).populate('planId', 'name validityInDays categoryId');

        if (!activeSub) return null;

        return {
            subscriptionId: activeSub._id,
            planName: activeSub.planId?.name || "Premium Care Plan",
            endDate: activeSub.endDate,
            remainingBenefits: activeSub.remainingBenefits,
            discountPercentages: activeSub.discountPercentages
        };
    } catch (error) {
        console.error("Error populating subscription metadata:", error);
        return null;
    }
};

module.exports = {
    checkAndApplyBenefit,
    checkAndApplyServiceDiscount,
    deductBenefitCount,
    refundBenefitCount,
    getActiveSubscriptionMetadata
};