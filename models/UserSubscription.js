const mongoose = require('mongoose');

const userSubscriptionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPlan', required: true },

    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },

    status: {
        type: String,
        enum: ['Pending', 'Active', 'Expired', 'Cancelled'],
        default: 'Pending'
    },

    remainingBenefits: {
        freeDoctorAppointmentsCount: { type: Number, default: 0 },
        freeClinicOOPDVisitCount: { type: Number, default: 0 },
        freeLabDeliveriesCount: { type: Number, default: 0 },
        freePharmacyDeliveriesCount: { type: Number, default: 0 },
        freeAmbulanceTripsCount: { type: Number, default: 0 },
        freeDiabetecCoachCount: { type: Number, default: 0 }
    },
    //  ADDED: Snapshot of Percentage Discounts at the time of Purchase
    discountPercentages: {
        doctorAppointment: { type: Number, default: 0, min: 0, max: 100 },
        clinicOpd: { type: Number, default: 0, min: 0, max: 100 },
        labTest: { type: Number, default: 0, min: 0, max: 100 },
        labDelivery: { type: Number, default: 0, min: 0, max: 100 },
        pharmacy: { type: Number, default: 0, min: 0, max: 100 },
        food: { type: Number, default: 0, min: 0, max: 100 },
        ambulance: { type: Number, default: 0, min: 0, max: 100 },
        diabeticCoach: { type: Number, default: 0, min: 0, max: 100 }
    },
    paymentStatus: {
        type: String,
        enum: ['Pending', 'Paid', 'Failed'],
        default: 'Pending'
    },

    razorpayOrderId: { type: String, default: "" },
    razorpayPaymentId: { type: String, default: "" },
    razorpaySignature: { type: String, default: "" },
    paymentDetails: { type: Object, default: {} }

}, { timestamps: true });

module.exports = mongoose.model('UserSubscription', userSubscriptionSchema);