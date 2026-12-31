const mongoose = require('mongoose');

const subscriptionPlanSchema = new mongoose.Schema({
    categoryId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SubscriptionCategory',
        required: [true, "Category reference is required"]
    },
    diseaseIds: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SubscriptionDisease'
    }],

    name: {
        type: String,
        required: [true, "Plan name is required"],
        trim: true
    },

    planImage: {
        type: String,
        default: null
    },

    validityInDays: {
        type: Number,
        required: [true, "Validity in days is required"]
    },

    price: {
        type: Number,
        required: [true, "Plan price is required"],
        min: 0
    },

    description: { type: String, default: "" },
    features: [{ type: String }],
    termsAndConditions: { type: String, default: "" },

    benefits: {
        unlimitedCodAccess: { type: Boolean, default: true },
        freeDoctorAppointmentsCount: { type: Number, default: 0 },
        freeClinicOOPDVisitCount: { type: Number, default: 0 },
        freeLabDeliveriesCount: { type: Number, default: 0 },
        freePharmacyDeliveriesCount: { type: Number, default: 0 },
        freeAmbulanceTripsCount: { type: Number, default: 0 },
        freeDiabetecCoachCount: { type: Number, default: 0 }
    },

    isActive: { type: Boolean, default: true }
}, { timestamps: true });

module.exports = mongoose.model('SubscriptionPlan', subscriptionPlanSchema);