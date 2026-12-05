// controllers/clinic/clinicDoctorPannel/clinicDocCases.js

const Appointment = require('../../../models/Appointment');
const Prescription = require('../../../models/Prescription');
const Bed = require('../../../models/Bed');
const Ward = require('../../../models/Ward');
const ReferredToAnotherDoctor = require('../../../models/ReferredToAnotherDoctor');
const Doctor = require('../../../models/Doctor');
const Clinic = require('../../../models/Clinic');
const Pharmacy = require('../../../models/Pharmacy');
const Lab = require('../../../models/Lab');
const { getOpdTokenQueueStatus } = require('../../../utils/opdTokenHelper');
const { sendPushNotification } = require('../../../utils/notification');
const mongoose = require('mongoose');
const moment = require('moment');

// ==========================================
// Helper 1: Human-readable shift duration
// ==========================================
const formatShiftDuration = (startTime, endTime = new Date()) => {
    if (!startTime) return "0 mins";
    const diffMs = Math.max(0, new Date(endTime).getTime() - new Date(startTime).getTime());
    const totalMinutes = Math.floor(diffMs / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const mins = totalMinutes % 60;

    const parts = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours} hr${hours > 1 ? 's' : ''}`);
    parts.push(`${mins} min${mins !== 1 ? 's' : ''}`);
    return parts.join(' ');
};

// ==========================================
// Helper 2: Enrich treatmentHistory with live shift durations
// ==========================================
const enrichTreatmentHistory = (historyArray = [], appointmentStatus = 'Pending') => {
    const now = new Date();
    const isCaseClosed = [
        'Completed',
        'Cancelled-By-User',
        'Cancelled-By-Doctor',
        'Cancelled-By-Clinic',
        'No-Show'
    ].includes(appointmentStatus);

    return (historyArray || []).map((item, index) => {
        const startRef = item.assignedAt || item.startTime || item.timestamp;
        const endRef = item.endTime || null;
        const isLastEntry = index === historyArray.length - 1;

        let computedDuration = item.durationDisplay || "";
        if (!computedDuration && startRef) {
            if (!endRef && !isCaseClosed && isLastEntry) {
                computedDuration = `${formatShiftDuration(startRef, now)} (Active Duty)`;
            } else {
                computedDuration = formatShiftDuration(startRef, endRef || now);
            }
        }

        return {
            ...item,
            stepNumber: index + 1,
            fromDoctorName: item.fromDoctorId?.name || null,
            fromDoctorSpeciality: item.fromDoctorId?.speciality || null,
            toDoctorName: item.toDoctorId?.name || "Assigned Doctor",
            toDoctorSpeciality: item.toDoctorId?.speciality || null,
            acceptanceStatus: item.acceptanceStatus || 'Pending-Acceptance',
            isCurrentlyActive: Boolean(!endRef && !isCaseClosed && isLastEntry && item.acceptanceStatus === 'Accepted'),
            isAwaitingAcceptance: Boolean(!endRef && !isCaseClosed && isLastEntry && item.acceptanceStatus === 'Pending-Acceptance'),
            durationDisplay: computedDuration
        };
    });
};

// ==========================================
// Helper 3: Resolve Clean Patient Profile
// ==========================================
const resolvePatientProfile = (appt) => {
    const user = appt.userId;
    const primaryPatient = Array.isArray(appt.patients) && appt.patients.length > 0 ? appt.patients[0] : {};

    const rawName = (primaryPatient.patientName || "").trim();
    const lowerName = rawName.toLowerCase();
    const lowerRel = (primaryPatient.relation || "").trim().toLowerCase();

    const isSelf =
        Boolean(primaryPatient.isMainUser) ||
        lowerRel === 'self' ||
        lowerName === 'self' ||
        lowerName.includes('myself') ||
        !rawName;

    let matchedFamilyMember = null;
    if (!isSelf && user?.familyMember && Array.isArray(user.familyMember)) {
        matchedFamilyMember = user.familyMember.find(
            (fm) =>
                (fm.memberName && rawName && fm.memberName.trim().toLowerCase() === lowerName) ||
                (fm.relation && lowerRel && fm.relation.trim().toLowerCase() === lowerRel)
        );
    }

    const resolvedName = isSelf
        ? (user?.name || rawName || "Patient")
        : (rawName || matchedFamilyMember?.memberName || "Family Member");

    const resolvedAge =
        primaryPatient.patientAge ||
        (matchedFamilyMember?.dob ? moment().diff(moment(matchedFamilyMember.dob), 'years') : null) ||
        user?.age ||
        (user?.dob ? moment().diff(moment(user.dob), 'years') : null);

    const resolvedGender =
        primaryPatient.gender ||
        matchedFamilyMember?.gender ||
        (isSelf ? user?.gender : null) ||
        "N/A";

    const resolvedBloodGroup =
        appt.clinicalSummary?.bloodGroup ||
        (isSelf ? user?.bloodgroup : null) ||
        "N/A";

    const resolvedPhone =
        appt.address?.phone ||
        matchedFamilyMember?.phone ||
        user?.phone ||
        "N/A";

    const resolvedProfilePic =
        (!isSelf && matchedFamilyMember?.profilePic)
            ? matchedFamilyMember.profilePic
            : (user?.profilePic || null);

    return {
        patientName: resolvedName,
        age: resolvedAge,
        gender: resolvedGender,
        relation: isSelf ? "Self" : (matchedFamilyMember?.relation || primaryPatient.relation || "Family Member"),
        phone: resolvedPhone,
        email: isSelf ? (user?.email || null) : null,
        bloodGroup: resolvedBloodGroup,
        profilePic: resolvedProfilePic,
        reasonForVisit: primaryPatient.reasonForVisit || appt.bookingReason || "",
        isMainUser: isSelf,
        diabeticProfile: isSelf && user ? {
            diabeticType: user.diabeticType || "",
            sinceHowLong: user.sinceHowLong?.formatted || user.diabeticduration || "",
            height: user.height || "",
            weight: user.weight || "",
            takingMedicines: user.takingmedicines || "",
            conditionStatus: user.conditionStatus || null,
            familyHistory: user.familyHistory || null
        } : null
    };
};

// ==========================================
// Helper 4: Build Appointment ID Filter (_id or bookingId)
// ==========================================
const buildIdCondition = (idParam) => {
    const cleanId = String(idParam || '').trim();
    if (!cleanId) return null;
    return mongoose.Types.ObjectId.isValid(cleanId)
        ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
        : { bookingId: cleanId };
};

// ==========================================
// Helper 5: Build Complete Non-Destructive Referral Chain History
// Fetches all previous doctors' vitals, prescriptions, pharmacy medicines & lab tests
// ==========================================
const buildReferralChainHistory = async (startFromAppointmentId) => {
    const chain = [];
    const visitedIds = new Set();
    let currentRefId = startFromAppointmentId?._id || startFromAppointmentId || null;
    let safetyHopCount = 0;

    while (currentRefId && safetyHopCount < 10) {
        const idStr = String(currentRefId);
        if (visitedIds.has(idStr)) break;
        visitedIds.add(idStr);
        safetyHopCount += 1;

        const prevAppt = await Appointment.findById(currentRefId)
            .populate('doctorId', 'name email phone speciality qualification cabinNumber profileImage')
            .populate('clinicPharmacyReferral.pharmacyId', 'name phone address city')
            .populate('clinicLabReferral.labId', 'name phone address city')
            .populate('bedsideCareTeam.doctorId', 'name speciality qualification profileImage')
            .lean();

        if (!prevAppt) break;

        const prevPrescriptions = await Prescription.find({ appointmentId: prevAppt._id })
            .populate('doctorId', 'name speciality qualification signatureImage profileImage')
            .sort({ createdAt: -1 })
            .lean();

        chain.push({
            appointmentId: prevAppt._id,
            bookingId: prevAppt.bookingId,
            bookingType: prevAppt.bookingType,
            appointmentDate: prevAppt.appointmentDate,
            appointmentTime: prevAppt.appointmentTime,
            status: prevAppt.status,
            doctor: prevAppt.doctorId || null,
            vitals: prevAppt.clinicalSummary?.vitals || null,
            clinicalSummary: {
                chiefComplaint: prevAppt.clinicalSummary?.chiefComplaint || "",
                diagnosis: prevAppt.clinicalSummary?.diagnosis || "",
                investigation: prevAppt.clinicalSummary?.investigation || "",
                doctorSuggestions: prevAppt.clinicalSummary?.doctorSuggestions || "",
                treatmentResult: prevAppt.clinicalSummary?.treatmentResult || "",
                uploadedReports: prevAppt.clinicalSummary?.uploadedReports || []
            },
            prescriptions: prevPrescriptions,
            prescribedMedicinesToPharmacy: prevAppt.clinicPharmacyReferral || null,
            prescribedLabTests: prevAppt.clinicLabReferral || null,
            secondaryOpinions: prevAppt.bedsideCareTeam || []
        });

        currentRefId = prevAppt.referredFromAppointmentId || null;
    }

    // Immediate referring doctor is index 0; chronological order is reversed
    const immediatePreviousDoctorRecord = chain.length > 0 ? chain[0] : null;
    const chronologicalChain = [...chain].reverse();

    const previousDoctorPrescriptions = [];
    const previousMedicines = [];
    const previousLabTests = [];

    chronologicalChain.forEach((step) => {
        const docName = step.doctor?.name || "Previous Doctor";

        if (Array.isArray(step.prescriptions)) {
            step.prescriptions.forEach((rx) => {
                previousDoctorPrescriptions.push(rx);
                if (Array.isArray(rx.medicines)) {
                    rx.medicines.forEach((m) => {
                        previousMedicines.push({
                            ...m,
                            prescribedByDoctor: docName,
                            sourceBookingId: step.bookingId,
                            source: 'Prescription'
                        });
                    });
                }
            });
        }

        if (step.prescribedMedicinesToPharmacy?.medicines?.length > 0) {
            step.prescribedMedicinesToPharmacy.medicines.forEach((pm) => {
                previousMedicines.push({
                    ...pm,
                    prescribedByDoctor: docName,
                    sourceBookingId: step.bookingId,
                    source: 'Clinic-Pharmacy-Referral'
                });
            });
        }

        if (step.prescribedLabTests?.tests?.length > 0) {
            step.prescribedLabTests.tests.forEach((lt) => {
                previousLabTests.push({
                    ...lt,
                    priority: step.prescribedLabTests.priority || 'Routine',
                    prescribedByDoctor: docName,
                    sourceBookingId: step.bookingId,
                    sentAt: step.prescribedLabTests.sentAt || null
                });
            });
        }
    });

    return {
        immediatePreviousDoctorRecord,
        referralChainHistory: chronologicalChain,
        previousDoctorPrescriptions,
        previousMedicines,
        previousLabTests
    };
};

// ==========================================
// Shared Core: Lightweight List Fetcher (With isReferredCase Flag)
// ==========================================
const fetchCategoryAppointmentsList = async (req, res, categoryMode) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const { status, date, search, skipped, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, parseInt(limit, 10) || 20);
        const skip = (pageNum - 1) * limitNum;

        const andConditions = [
            {
                $or: [
                    { doctorId: doctorId },
                    { pendingDoctorId: doctorId },
                    { 'bedsideCareTeam.doctorId': doctorId }
                ]
            }
        ];

        if (clinicId) {
            andConditions.push({ clinicId });
        }

        if (categoryMode === 'OPD') {
            andConditions.push({ bookingType: 'Appointment' });
            if (skipped === 'true') {
                andConditions.push({ isTokenSkipped: true });
            } else if (skipped === 'false') {
                andConditions.push({ isTokenSkipped: { $ne: true } });
            }
        } else if (categoryMode === 'IPD') {
            andConditions.push({ bookingType: 'Admission' });
        } else if (categoryMode === 'EMERGENCY') {
            andConditions.push({
                $or: [
                    { bookingType: 'Emergency' },
                    { triageLevel: 'Emergency' }
                ]
            });
        }

        if (status && String(status).trim() !== '') {
            const cleanStatus = String(status).trim();
            if (cleanStatus.toLowerCase() === 'active') {
                andConditions.push({
                    status: { $in: ['Pending', 'Clinic-Pending', 'Confirmed', 'In-Progress', 'Discharge-Pending', 'Rescheduled'] }
                });
            } else if (cleanStatus.toLowerCase() === 'history') {
                andConditions.push({
                    status: { $in: ['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'] }
                });
            } else {
                andConditions.push({ status: cleanStatus });
            }
        }

        if (date && date !== 'all' && String(date).trim() !== '') {
            const targetMoment = String(date).toLowerCase() === 'today' ? moment() : moment(date);
            if (!targetMoment.isValid()) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid date format. Please use YYYY-MM-DD or 'today'."
                });
            }
            const dayStart = targetMoment.clone().startOf('day').toDate();
            const dayEnd = targetMoment.clone().endOf('day').toDate();

            andConditions.push({
                $or: [
                    { appointmentDate: { $gte: dayStart, $lte: dayEnd } },
                    {
                        bookingType: { $in: ['Admission', 'Emergency'] },
                        startDate: { $lte: dayEnd },
                        endDate: { $gte: dayStart }
                    }
                ]
            });
        }

        if (search && String(search).trim() !== '') {
            const regex = new RegExp(String(search).trim(), 'i');
            andConditions.push({
                $or: [
                    { bookingId: regex },
                    { formattedToken: regex },
                    { "patients.patientName": regex },
                    { "address.name": regex },
                    { "address.phone": regex },
                    { wardName: regex },
                    { bedNumber: regex },
                    { bookingReason: regex }
                ]
            });
        }

        const query = { $and: andConditions };
        const sortOrder = categoryMode === 'OPD'
            ? { appointmentDate: -1, isTokenSkipped: 1, tokenNumber: 1, createdAt: 1 }
            : { appointmentDate: -1, createdAt: -1 };

        const [totalDocs, docs] = await Promise.all([
            Appointment.countDocuments(query),
            Appointment.find(query)
                .select('_id bookingId bookingType consultationType status doctorAcceptanceStatus triageLevel bookingReason isDoctorSelectedAlready isReferredCase referralRecordId referredByDoctorId appointmentDate appointmentTime startDate endDate stayDuration wardName bedNumber ambulanceId totalAmount paymentStatus userId clinicId doctorId pendingDoctorId tokenNumber formattedToken tokenIntervalMinutes opdRoomNumber isTokenSkipped tokenSkipCount tokenSkippedAt tokenSkipReason patients address createdAt')
                .populate('userId', 'name phone profilePic gender dob age familyMember')
                .populate('ambulanceId', 'vehicleNumber vehicleType')
                .sort(sortOrder)
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = await Promise.all(
            docs.map(async (appt) => {
                const patientProfile = resolvePatientProfile(appt);
                const dateVal = appt.appointmentDate || appt.startDate;
                const isPendingHandover = Boolean(
                    appt.pendingDoctorId && String(appt.pendingDoctorId) === String(doctorId)
                );
                const acceptanceState = appt.doctorAcceptanceStatus || 'Pending';

                const baseItem = {
                    _id: appt._id,
                    bookingId: appt.bookingId,
                    categoryTag: categoryMode,
                    bookingType: appt.bookingType,
                    status: appt.status,
                    doctorAcceptanceStatus: acceptanceState,
                    isDoctorSelectedAlready: Boolean(appt.isDoctorSelectedAlready),
                    isReferredCase: Boolean(appt.isReferredCase || appt.referralRecordId),
                    canRespondToAssignment: ((String(appt.doctorId) === String(doctorId) && acceptanceState === 'Pending') || isPendingHandover) &&
                        !['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appt.status),
                    patient: {
                        name: patientProfile.patientName,
                        age: patientProfile.age,
                        gender: patientProfile.gender,
                        phone: patientProfile.phone,
                        profilePic: patientProfile.profilePic
                    },
                    reasonForVisit: patientProfile.reasonForVisit,
                    paymentStatus: appt.paymentStatus || 'Pending',
                    totalAmount: appt.totalAmount || 0,
                    createdAt: appt.createdAt
                };

                if (categoryMode === 'OPD') {
                    const queueInfo = appt.tokenNumber
                        ? await getOpdTokenQueueStatus(appt)
                        : null;

                    return {
                        ...baseItem,
                        consultationType: appt.consultationType || 'Clinic Visit',
                        appointmentDate: dateVal ? moment(dateVal).format('YYYY-MM-DD') : null,
                        appointmentTime: appt.appointmentTime || "10:30 AM",
                        tokenNumber: appt.tokenNumber || null,
                        formattedToken: appt.formattedToken || "",
                        tokenIntervalMinutes: appt.tokenIntervalMinutes || null,
                        opdRoomNumber: appt.opdRoomNumber || "",
                        isTokenSkipped: Boolean(appt.isTokenSkipped),
                        tokenSkipCount: appt.tokenSkipCount || 0,
                        tokenSkipReason: appt.tokenSkipReason || "",
                        tokenSkippedAt: appt.tokenSkippedAt || null,
                        queueInfo
                    };
                }

                if (categoryMode === 'IPD') {
                    return {
                        ...baseItem,
                        wardName: appt.wardName || null,
                        bedNumber: appt.bedNumber || null,
                        stayDuration: appt.stayDuration || 1,
                        startDate: appt.startDate ? moment(appt.startDate).format('YYYY-MM-DD') : null,
                        endDate: appt.endDate ? moment(appt.endDate).format('YYYY-MM-DD') : null
                    };
                }

                return {
                    ...baseItem,
                    triageLevel: appt.triageLevel || 'Emergency',
                    appointmentDate: dateVal ? moment(dateVal).format('YYYY-MM-DD') : null,
                    appointmentTime: appt.appointmentTime || null,
                    wardName: appt.wardName || null,
                    bedNumber: appt.bedNumber || null,
                    hasAmbulance: Boolean(appt.ambulanceId),
                    ambulanceVehicleNumber: appt.ambulanceId?.vehicleNumber || null
                };
            })
        );

        return res.status(200).json({
            success: true,
            category: categoryMode,
            totalDocs,
            totalPages: Math.ceil(totalDocs / limitNum) || 1,
            currentPage: pageNum,
            limit: limitNum,
            count: data.length,
            data
        });
    } catch (error) {
        console.error(`Get Clinic Doctor ${categoryMode} List Error:`, error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// Shared Core: Full 360° Appointment Detail By ID
// (Shows Primary + Secondary/Bedside Doctor Treatments, Prescriptions, Medicines & Tests)
// ==========================================
const fetchCategoryAppointmentById = async (req, res, categoryMode) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id);

        if (!idCondition) {
            return res.status(400).json({
                success: false,
                message: "Appointment ID or bookingId is required."
            });
        }

        const andConditions = [
            idCondition,
            {
                $or: [
                    { doctorId: doctorId },
                    { pendingDoctorId: doctorId },
                    { 'bedsideCareTeam.doctorId': doctorId }
                ]
            }
        ];

        if (clinicId) {
            andConditions.push({ clinicId });
        }

        if (categoryMode === 'OPD') {
            andConditions.push({ bookingType: 'Appointment' });
        } else if (categoryMode === 'IPD') {
            andConditions.push({ bookingType: 'Admission' });
        } else if (categoryMode === 'EMERGENCY') {
            andConditions.push({
                $or: [
                    { bookingType: 'Emergency' },
                    { triageLevel: 'Emergency' }
                ]
            });
        }

        const appointment = await Appointment.findOne({ $and: andConditions })
            .populate(
                'userId',
                'name email phone profilePic gender dob age bloodgroup height weight diabeticType sinceHowLong diabeticduration takingmedicines otherMedicalCondition conditionStatus familyHistory familyMember insuranceDetails emergencyContact userAddress'
            )
            .populate(
                'clinicId',
                'name clinicName email phoneNumber alternatePhoneNumber address city state country image posterimage is24x7 isOPD isIPD isEmergency isAmbulanceAvailable MorningStartTime MorningEndTime eveningStartTime eveningEndTime holiday'
            )
            .populate(
                'doctorId',
                'name email phone speciality qualification qualifications experienceYears gender profileImage signatureImage cabinNumber department dutyStatus fees consultationStatus'
            )
            .populate(
                'pendingDoctorId',
                'name speciality qualification profileImage phone dutyStatus'
            )
            .populate('wardId', 'name type totalBeds availableBeds pricePerDay')
            .populate('bedId', 'bedNumber status pricePerDay')
            .populate('ambulanceId', 'name vehicleNumber vehicleType phone pricing supportStaff')
            .populate('opdAppointmentId', 'bookingId appointmentDate appointmentTime status')
            .populate('referredByDoctorId', 'name email phone speciality qualification cabinNumber profileImage')
            .populate('referredFromAppointmentId', 'bookingId appointmentDate appointmentTime clinicalSummary')
            .populate('referralRecordId', 'referralCode reason clinicalNotes priority bookedAt feeAmount paymentMethod paymentStatus')
            .populate('prescriptionId')
            .populate('couponDetails.couponId', 'couponName discountPercentage maxDiscount')
            .populate('clinicPharmacyReferral.pharmacyId', 'name phone address city')
            .populate('clinicLabReferral.labId', 'name phone address city')
            .populate('admissionReferral.wardId', 'name type pricePerDay')
            .populate('admissionReferral.bedId', 'bedNumber status pricePerDay')
            .populate('admissionReferral.admissionAppointmentId', 'bookingId status wardName bedNumber startDate endDate')
            .populate('treatmentHistory.fromDoctorId', 'name speciality qualification profileImage phone')
            .populate('treatmentHistory.toDoctorId', 'name speciality qualification profileImage phone')
            .populate('bedsideCareTeam.doctorId', 'name speciality qualification profileImage phone dutyStatus')
            .lean();

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: `${categoryMode} appointment not found or you are not authorized to view it.`
            });
        }

        const targetClinicId = appointment.clinicId?._id || appointment.clinicId || clinicId;

        const [prescriptions, referralHistoryBundle, hasClinicPharmacy, hasClinicLab] = await Promise.all([
            Prescription.find({ appointmentId: appointment._id })
                .populate('doctorId', 'name speciality qualification signatureImage profileImage')
                .sort({ createdAt: -1 })
                .lean(),
            appointment.referredFromAppointmentId
                ? buildReferralChainHistory(appointment.referredFromAppointmentId)
                : Promise.resolve({
                    immediatePreviousDoctorRecord: null,
                    referralChainHistory: [],
                    previousDoctorPrescriptions: [],
                    previousMedicines: [],
                    previousLabTests: []
                }),
            targetClinicId
                ? Pharmacy.exists({ clinicId: targetClinicId, isClinic: true, isActive: true })
                : Promise.resolve(false),
            targetClinicId
                ? Lab.exists({ clinicId: targetClinicId, isClinic: true, isActive: true })
                : Promise.resolve(false)
        ]);

        const primaryDocIdStr = appointment.doctorId?._id ? String(appointment.doctorId._id) : null;
        const primaryDoctorPrescriptions = prescriptions.filter(
            (rx) => rx.doctorId && String(rx.doctorId._id || rx.doctorId) === primaryDocIdStr
        );
        const bedsideDoctorPrescriptions = prescriptions.filter(
            (rx) => rx.doctorId && String(rx.doctorId._id || rx.doctorId) !== primaryDocIdStr
        );

        const latestPrescription = prescriptions.length > 0 ? prescriptions[0] : null;
        const resolvedPatient = resolvePatientProfile(appointment);
        const enrichedTreatmentHistory = enrichTreatmentHistory(
            appointment.treatmentHistory,
            appointment.status
        );

        // Detailed Secondary / Bedside Doctor Treatments (Feedback + Vitals + Medicines + Prescriptions)
        const secondaryDoctorTreatments = (appointment.bedsideCareTeam || []).map((member) => {
            const mDocId = member.doctorId?._id ? String(member.doctorId._id) : String(member.doctorId || '');
            const memberPrescriptions = prescriptions.filter(
                (rx) => rx.doctorId && String(rx.doctorId._id || rx.doctorId) === mDocId
            );
            const latestFb = Array.isArray(member.specialistFeedback) && member.specialistFeedback.length > 0
                ? member.specialistFeedback[member.specialistFeedback.length - 1]
                : null;

            return {
                doctor: member.doctorId || null,
                roleType: member.roleType || 'Secondary-Doctor',
                status: member.status,
                priority: member.priority,
                requestReason: member.requestReason,
                patientConditionAtRequest: member.patientConditionAtRequest,
                rejectionReason: member.rejectionReason || "",
                startTime: member.startTime || null,
                endTime: member.endTime || null,
                durationDisplay: member.durationDisplay || "",
                latestVitals: latestFb?.vitals || null,
                specialistFeedback: member.specialistFeedback || [],
                recommendedMedicines: member.recommendedMedicines || [],
                prescriptions: memberPrescriptions,
                requestedAt: member.requestedAt,
                respondedAt: member.respondedAt
            };
        });

        const treatmentTeamTimeline = [];
        if (appointment.doctorId) {
            const primaryShift = enrichedTreatmentHistory.find(
                (h) =>
                    h.toDoctorId &&
                    (h.toDoctorId._id?.toString() === appointment.doctorId._id?.toString())
            );
            treatmentTeamTimeline.push({
                doctorId: appointment.doctorId._id,
                name: appointment.doctorId.name,
                speciality: appointment.doctorId.speciality,
                qualification: appointment.doctorId.qualification || "MBBS",
                profileImage: appointment.doctorId.profileImage || null,
                role: "Primary Attending Doctor",
                joinedAt: primaryShift ? primaryShift.startTime : (appointment.startDate || appointment.createdAt),
                endedAt: primaryShift?.endTime || null,
                duration: primaryShift?.durationDisplay || "",
                prescriptions: primaryDoctorPrescriptions
            });
        }

        secondaryDoctorTreatments.forEach((sec) => {
            if (sec.doctor) {
                treatmentTeamTimeline.push({
                    doctorId: sec.doctor._id,
                    name: sec.doctor.name,
                    speciality: sec.doctor.speciality,
                    qualification: sec.doctor.qualification || "MBBS",
                    profileImage: sec.doctor.profileImage || null,
                    role: sec.roleType,
                    status: sec.status,
                    priority: sec.priority,
                    requestReason: sec.requestReason,
                    requestedAt: sec.requestedAt,
                    respondedAt: sec.respondedAt,
                    specialistFeedback: sec.specialistFeedback,
                    recommendedMedicines: sec.recommendedMedicines,
                    prescriptions: sec.prescriptions
                });
            }
        });

        // Accurate attribution per prescription + bedside medicines + pharmacy referral
        const currentMedicines = [];
        prescriptions.forEach((rx) => {
            const docName = rx.doctorId?.name || appointment.doctorId?.name || "Doctor";
            const isSec = rx.doctorId && String(rx.doctorId._id || rx.doctorId) !== primaryDocIdStr;
            if (Array.isArray(rx.medicines)) {
                rx.medicines.forEach((m) => {
                    currentMedicines.push({
                        ...m,
                        prescribedByDoctor: docName,
                        doctorRole: isSec ? 'Secondary-Doctor' : 'Primary-Doctor',
                        sourceBookingId: appointment.bookingId,
                        source: isSec ? 'Secondary-Doctor-Prescription' : 'Primary-Doctor-Prescription'
                    });
                });
            }
        });
        secondaryDoctorTreatments.forEach((sec) => {
            const docName = sec.doctor?.name || "Secondary Doctor";
            (sec.recommendedMedicines || []).forEach((rm) => {
                currentMedicines.push({
                    ...rm,
                    prescribedByDoctor: docName,
                    doctorRole: sec.roleType,
                    sourceBookingId: appointment.bookingId,
                    source: 'Secondary-Doctor-Bedside'
                });
            });
        });
        if (appointment.clinicPharmacyReferral?.medicines?.length > 0) {
            appointment.clinicPharmacyReferral.medicines.forEach((pm) => {
                currentMedicines.push({
                    ...pm,
                    prescribedByDoctor: pm.prescribedByName || appointment.doctorId?.name || "Doctor",
                    sourceBookingId: appointment.bookingId,
                    source: 'Clinic-Pharmacy-Referral'
                });
            });
        }

        const currentLabTests = (appointment.clinicLabReferral?.tests || []).map((lt) => ({
            ...lt,
            priority: appointment.clinicLabReferral?.priority || 'Routine',
            prescribedByDoctor: lt.prescribedByName || appointment.doctorId?.name || "Doctor",
            sourceBookingId: appointment.bookingId,
            sentAt: appointment.clinicLabReferral?.sentAt || null
        }));

        const currentDoctorRecord = {
            appointmentId: appointment._id,
            bookingId: appointment.bookingId,
            status: appointment.status,
            doctor: appointment.doctorId || null,
            vitals: appointment.clinicalSummary?.vitals || null,
            clinicalSummary: appointment.clinicalSummary || null,
            prescriptions: primaryDoctorPrescriptions,
            allPrescriptionsOnCase: prescriptions,
            prescribedMedicinesToPharmacy: appointment.clinicPharmacyReferral || null,
            prescribedLabTests: appointment.clinicLabReferral || null,
            admissionReferral: appointment.admissionReferral || null,
            secondaryOpinions: appointment.bedsideCareTeam || [],
            secondaryDoctorTreatments
        };

        const combinedClinicalView = {
            allMedicinesHistory: [
                ...referralHistoryBundle.previousMedicines,
                ...currentMedicines
            ],
            allLabTestsHistory: [
                ...referralHistoryBundle.previousLabTests,
                ...currentLabTests
            ],
            allPrescriptionsHistory: [
                ...referralHistoryBundle.previousDoctorPrescriptions,
                ...prescriptions
            ]
        };

        const clinicalFiles = {
            prescriptionPdf: latestPrescription?.pdfUrl || null,
            dischargeSummaryPdf: appointment.clinicalSummary?.dischargeSummaryPdf || null,
            uploadedReports: appointment.clinicalSummary?.uploadedReports || [],
            insuranceDocument: appointment.insuranceDetails?.insuranceDocument || null
        };

        let stayCalculation = null;
        if (appointment.bookingType === 'Admission' || appointment.bedId || appointment.wardId) {
            const perDayBedPrice = Number(
                appointment.bedId?.pricePerDay || appointment.wardId?.pricePerDay || 0
            );
            const checkIn = moment(appointment.startDate || appointment.createdAt);
            const checkOut = moment(appointment.clinicalSummary?.dischargedAt || new Date());
            const exactHours = Number(Math.max(0, checkOut.diff(checkIn) / (1000 * 60 * 60)).toFixed(1));
            const actualStayDays = Math.max(1, Math.ceil(exactHours / 24));
            const bookedDays = Number(appointment.stayDuration || 1);

            stayCalculation = {
                wardName: appointment.wardName || appointment.wardId?.name || null,
                wardType: appointment.wardId?.type || null,
                bedNumber: appointment.bedNumber || appointment.bedId?.bedNumber || null,
                bedStatus: appointment.bedId?.status || null,
                pricePerDay: perDayBedPrice,
                bookedDays,
                actualStayDays,
                exactStayHours: exactHours,
                startDate: appointment.startDate || null,
                endDate: appointment.endDate || null
            };
        }

        const billingSummary = {
            baseDoctorFee: appointment.pricingBreakdown?.baseFee || 0,
            originalBaseFee: appointment.pricingBreakdown?.originalBaseFee || 0,
            bedOrVisitCharges: appointment.pricingBreakdown?.visitCharges || 0,
            ambulanceOrExtraCharges: appointment.pricingBreakdown?.extraCharges || 0,
            specialServices: appointment.specialServices || [],
            discountAmount: appointment.pricingBreakdown?.discountAmount || 0,
            couponDetails: appointment.couponDetails || null,
            subtotal: appointment.pricingBreakdown?.subtotal || appointment.totalAmount || 0,
            totalAmount: appointment.totalAmount || 0,
            paymentStatus: appointment.paymentStatus || 'Pending',
            paymentMethod: appointment.paymentMethod || appointment.paymentDetails?.method || null,
            paymentDetails: appointment.paymentDetails || null
        };

        const tokenQueueStatus = categoryMode === 'OPD'
            ? await getOpdTokenQueueStatus({
                ...appointment,
                clinicId: appointment.clinicId?._id || appointment.clinicId,
                doctorId: appointment.doctorId?._id || appointment.doctorId
            })
            : null;

        const isReferred = Boolean(appointment.isReferredCase || appointment.referralRecordId);
        const isPrimaryDoctor = Boolean(
            appointment.doctorId &&
            appointment.doctorId._id?.toString() === String(doctorId)
        );
        const isPendingHandoverTarget = Boolean(
            appointment.pendingDoctorId &&
            appointment.pendingDoctorId._id?.toString() === String(doctorId)
        );
        const myBedsideEntry = Array.isArray(appointment.bedsideCareTeam)
            ? appointment.bedsideCareTeam.find(
                (m) => m.doctorId && (String(m.doctorId._id || m.doctorId) === String(doctorId))
            )
            : null;
        const isBedsideCase = Boolean(myBedsideEntry && !isPrimaryDoctor);
        const acceptanceState = appointment.doctorAcceptanceStatus || 'Pending';

        let doctorRoleInCase = 'PRIMARY';
        if (isPendingHandoverTarget && !isPrimaryDoctor) doctorRoleInCase = 'INCOMING_TRANSFER';
        else if (isBedsideCase) doctorRoleInCase = 'BEDSIDE';

        let ipdCaseStatusEnum = null;
        if (categoryMode === 'IPD') {
            ipdCaseStatusEnum = 'PENDING';
            if (appointment.status === 'In-Progress') ipdCaseStatusEnum = 'ADMITTED';
            else if (appointment.status === 'Discharge-Pending') ipdCaseStatusEnum = 'DISCHARGE_PENDING';
            else if (appointment.status === 'Completed') ipdCaseStatusEnum = 'DISCHARGED';
            else if (['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appointment.status)) {
                ipdCaseStatusEnum = 'CANCELLED';
            }
        }

        return res.status(200).json({
            success: true,
            category: categoryMode,
            isReferredCase: isReferred,
            data: {
                ...appointment,
                categoryTag: categoryMode,
                isReferredCase: isReferred,
                doctorRoleInCase,
                isBedsideCase,
                ...(ipdCaseStatusEnum ? { ipdCaseStatusEnum } : {}),
                clinicFacilities: {
                    hasClinicPharmacy: Boolean(hasClinicPharmacy),
                    hasClinicLab: Boolean(hasClinicLab)
                },
                tokenQueueStatus,
                resolvedPatient,
                treatmentHistory: enrichedTreatmentHistory,
                treatmentTeamTimeline,
                secondaryDoctorTreatments,
                primaryDoctorPrescriptions,
                bedsideDoctorPrescriptions,
                stayCalculation,
                billingSummary,
                clinicalFiles,
                prescriptions,
                previousDoctorRecord: referralHistoryBundle.immediatePreviousDoctorRecord,
                previousDoctorPrescriptions: referralHistoryBundle.previousDoctorPrescriptions,
                referralChainHistory: referralHistoryBundle.referralChainHistory,
                currentDoctorRecord,
                combinedClinicalView,
                doctorPermissions: {
                    isPrimaryDoctor,
                    isPendingHandoverTarget,
                    doctorAcceptanceStatus: acceptanceState,
                    canRespondToAssignment: ((isPrimaryDoctor && acceptanceState === 'Pending') || isPendingHandoverTarget) &&
                        !['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appointment.status),
                    isBedsideSpecialist: Boolean(myBedsideEntry),
                    bedsideRequestStatus: myBedsideEntry?.status || null
                }
            }
        });
    } catch (error) {
        console.error(`Get Clinic Doctor ${categoryMode} By ID Error:`, error);
        return res.status(500).json({ success: false, message: error.message });
    }
};



// ==========================================
// 1. OPD LIST (Light Info)
// @route   GET /api/clinic/doctor-panel/opd/appointments
// ==========================================
const getClinicDoctorOpdList = (req, res) => fetchCategoryAppointmentsList(req, res, 'OPD');

// ==========================================
// 2. OPD DETAIL BY ID (Full 360° Info)
// @route   GET /api/clinic/doctor-panel/opd/appointments/:id
// ==========================================
const getClinicDoctorOpdById = (req, res) => fetchCategoryAppointmentById(req, res, 'OPD');

// ==========================================
// 3. IPD LIST (Light Info)
// @route   GET /api/clinic/doctor-panel/ipd/appointments
// ==========================================
const getClinicDoctorIpdList = (req, res) => fetchCategoryAppointmentsList(req, res, 'IPD');

// ==========================================
// 4. IPD DETAIL BY ID (Full 360° Info)
// @route   GET /api/clinic/doctor-panel/ipd/appointments/:id
// ==========================================
const getClinicDoctorIpdById = (req, res) => fetchCategoryAppointmentById(req, res, 'IPD');

// ==========================================
// 5. EMERGENCY LIST (Light Info)
// @route   GET /api/clinic/doctor-panel/emergency/appointments
// ==========================================
const getClinicDoctorEmergencyList = (req, res) => fetchCategoryAppointmentsList(req, res, 'EMERGENCY');

// ==========================================
// 6. EMERGENCY DETAIL BY ID (Full 360° Info)
// @route   GET /api/clinic/doctor-panel/emergency/appointments/:id
// ==========================================
const getClinicDoctorEmergencyById = (req, res) => fetchCategoryAppointmentById(req, res, 'EMERGENCY');

// ==========================================
// 7. CLINIC DOCTOR CALLS NEXT WAITING OPD TOKEN (Skips isTokenSkipped: true)
// @route   PATCH /api/clinic/doctor-panel/opd/call-next-token
// ==========================================
const callNextClinicOpdToken = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const { date } = req.body || {};

        const targetMoment = date ? moment(date) : moment();
        const dayStart = targetMoment.clone().startOf('day').toDate();
        const dayEnd = targetMoment.clone().endOf('day').toDate();

        const baseFilter = {
            doctorId,
            ...(clinicId ? { clinicId } : {}),
            bookingType: 'Appointment',
            appointmentDate: { $gte: dayStart, $lte: dayEnd }
        };

        await Appointment.updateMany(
            { ...baseFilter, status: 'In-Progress' },
            {
                $set: {
                    status: 'Completed',
                    'clinicalSummary.dischargedAt': new Date()
                }
            }
        );

        const nextAppointment = await Appointment.findOne({
            ...baseFilter,
            status: { $in: ['Confirmed', 'Pending', 'Clinic-Pending'] },
            tokenNumber: { $ne: null },
            isTokenSkipped: { $ne: true }
        })
            .sort({ tokenNumber: 1, createdAt: 1 })
            .populate('userId', 'name phone');

        if (!nextAppointment) {
            return res.status(404).json({
                success: false,
                message: "No unskipped waiting OPD tokens left in today's queue."
            });
        }

        nextAppointment.status = 'In-Progress';
        if (nextAppointment.doctorAcceptanceStatus !== 'Accepted') {
            nextAppointment.doctorAcceptanceStatus = 'Accepted';
            nextAppointment.doctorRespondedAt = new Date();
        }
        await nextAppointment.save();

        const cabinLabel = nextAppointment.opdRoomNumber || req.user.cabinNumber || "OPD Cabin";
        if (nextAppointment.userId?._id) {
            sendPushNotification(
                nextAppointment.userId._id,
                'user',
                `Your Turn! Token #${nextAppointment.formattedToken}`,
                `${req.user.name} is calling Token #${nextAppointment.formattedToken} in ${cabinLabel}. Please proceed inside.`,
                {
                    appointmentId: String(nextAppointment._id),
                    bookingId: String(nextAppointment.bookingId || ""),
                    formattedToken: String(nextAppointment.formattedToken || ""),
                    type: "OPD_TOKEN_CALLED"
                }
            ).catch(() => {});
        }

        const followingToken = await Appointment.findOne({
            ...baseFilter,
            status: { $in: ['Confirmed', 'Pending', 'Clinic-Pending'] },
            isTokenSkipped: { $ne: true },
            tokenNumber: { $gt: nextAppointment.tokenNumber }
        })
            .sort({ tokenNumber: 1 })
            .select('_id bookingId userId tokenNumber formattedToken tokenIntervalMinutes')
            .lean();

        if (followingToken && followingToken.userId) {
            const waitMins = followingToken.tokenIntervalMinutes || 15;
            sendPushNotification(
                followingToken.userId,
                'user',
                `Get Ready! Token #${followingToken.formattedToken} is Next`,
                `Token #${nextAppointment.formattedToken} is currently inside. Your turn (~${waitMins} mins) is next.`,
                {
                    appointmentId: String(followingToken._id),
                    bookingId: String(followingToken.bookingId || ""),
                    formattedToken: String(followingToken.formattedToken || ""),
                    type: "OPD_NEXT_TOKEN_ALERT"
                }
            ).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: `Now serving Token #${nextAppointment.formattedToken}.`,
            currentServingToken: nextAppointment.formattedToken,
            nextWaitingToken: followingToken?.formattedToken || null,
            data: nextAppointment
        });
    } catch (error) {
        console.error("Call Next OPD Token Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 8. CLINIC DOCTOR TEMPORARILY SKIPS AN OPD TOKEN (Patient Not Arrived Yet)
// @route   PATCH /api/clinic/doctor-panel/opd/skip-token/:id
// @access  Private (Clinic Doctor)
// ==========================================
const skipClinicOpdToken = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({
                success: false,
                message: "Appointment ID or bookingId is required."
            });
        }

        const { reason = "Patient not present when called", autoCallNext = false } = req.body || {};

        const appointment = await Appointment.findOne({
            $and: [
                idCondition,
                { doctorId },
                ...(clinicId ? [{ clinicId }] : []),
                { bookingType: 'Appointment' }
            ]
        }).populate('userId', 'name phone');

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "OPD appointment not found or not assigned to you."
            });
        }

        const closedStatuses = ['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (closedStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot skip token because appointment is already '${appointment.status}'.`
            });
        }

        const now = new Date();
        const cleanReason = String(reason || "Patient not present when called").trim();

        appointment.status = 'Confirmed'; // Keep booking alive so patient can be recalled later
        appointment.isTokenSkipped = true;
        appointment.tokenSkippedAt = now;
        appointment.tokenSkipCount = (appointment.tokenSkipCount || 0) + 1;
        appointment.tokenSkipReason = cleanReason;

        await appointment.save();

        const tokenLabel = appointment.formattedToken ? `Token #${appointment.formattedToken}` : `Appointment #${appointment.bookingId}`;
        const cabinLabel = appointment.opdRoomNumber || req.user.cabinNumber || "OPD Cabin";

        // Notify skipped patient
        if (appointment.userId?._id) {
            sendPushNotification(
                appointment.userId._id,
                'user',
                `${tokenLabel} Temporarily Skipped`,
                `You were not present when ${tokenLabel} was called by ${req.user.name}. Please report at ${cabinLabel} when you arrive.`,
                {
                    appointmentId: String(appointment._id),
                    bookingId: String(appointment.bookingId || ""),
                    formattedToken: String(appointment.formattedToken || ""),
                    type: "OPD_TOKEN_SKIPPED"
                }
            ).catch(() => {});
        }

        // Find next waiting unskipped token in queue
        const dayStart = moment(appointment.appointmentDate || now).startOf('day').toDate();
        const dayEnd = moment(appointment.appointmentDate || now).endOf('day').toDate();

        const nextWaitingAppt = await Appointment.findOne({
            doctorId,
            ...(clinicId ? { clinicId } : {}),
            bookingType: 'Appointment',
            status: { $in: ['Confirmed', 'Pending', 'Clinic-Pending'] },
            isTokenSkipped: { $ne: true },
            tokenNumber: { $ne: null },
            _id: { $ne: appointment._id },
            appointmentDate: { $gte: dayStart, $lte: dayEnd }
        }).sort({ tokenNumber: 1, createdAt: 1 });

        let autoCalledNextAppointment = null;
        if ((autoCallNext === true || autoCallNext === 'true') && nextWaitingAppt) {
            nextWaitingAppt.status = 'In-Progress';
            if (nextWaitingAppt.doctorAcceptanceStatus !== 'Accepted') {
                nextWaitingAppt.doctorAcceptanceStatus = 'Accepted';
                nextWaitingAppt.doctorRespondedAt = now;
            }
            await nextWaitingAppt.save();
            autoCalledNextAppointment = nextWaitingAppt;

            if (nextWaitingAppt.userId) {
                sendPushNotification(
                    nextWaitingAppt.userId,
                    'user',
                    `Your Turn! Token #${nextWaitingAppt.formattedToken}`,
                    `${req.user.name} is calling Token #${nextWaitingAppt.formattedToken} in ${cabinLabel}. Please proceed inside.`,
                    {
                        appointmentId: String(nextWaitingAppt._id),
                        formattedToken: String(nextWaitingAppt.formattedToken || ""),
                        type: "OPD_TOKEN_CALLED"
                    }
                ).catch(() => {});
            }
        }

        return res.status(200).json({
            success: true,
            message: `${tokenLabel} temporarily skipped.${autoCalledNextAppointment ? ` Now serving Token #${autoCalledNextAppointment.formattedToken}.` : ''}`,
            skippedToken: appointment.formattedToken || null,
            tokenSkipCount: appointment.tokenSkipCount,
            tokenSkipReason: appointment.tokenSkipReason,
            nextWaitingToken: nextWaitingAppt?.formattedToken || null,
            autoCalledNextAppointment,
            data: appointment
        });
    } catch (error) {
        console.error("Skip Clinic OPD Token Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 9. RECALL A TEMPORARILY SKIPPED OPD TOKEN (When Patient Arrives Back)
// @route   PATCH /api/clinic/doctor-panel/opd/recall-token/:id
// @access  Private (Clinic Doctor)
// ==========================================
const recallSkippedClinicOpdToken = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({
                success: false,
                message: "Appointment ID or bookingId is required."
            });
        }

        const { startImmediately = false } = req.body || {};

        const appointment = await Appointment.findOne({
            $and: [
                idCondition,
                { doctorId },
                ...(clinicId ? [{ clinicId }] : []),
                { bookingType: 'Appointment' }
            ]
        }).populate('userId', 'name phone');

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "OPD appointment not found or not assigned to you."
            });
        }

        if (!appointment.isTokenSkipped) {
            return res.status(400).json({
                success: false,
                message: "This token is not currently skipped."
            });
        }

        const now = new Date();
        const callNow = startImmediately === true || startImmediately === 'true';

        if (callNow) {
            const dayStart = moment(appointment.appointmentDate || now).startOf('day').toDate();
            const dayEnd = moment(appointment.appointmentDate || now).endOf('day').toDate();
            await Appointment.updateMany(
                {
                    doctorId,
                    ...(clinicId ? { clinicId } : {}),
                    bookingType: 'Appointment',
                    status: 'In-Progress',
                    appointmentDate: { $gte: dayStart, $lte: dayEnd },
                    _id: { $ne: appointment._id }
                },
                { $set: { status: 'Completed', 'clinicalSummary.dischargedAt': now } }
            );
            appointment.status = 'In-Progress';
        } else {
            appointment.status = 'Confirmed';
        }

        appointment.isTokenSkipped = false;
        await appointment.save();

        const tokenLabel = appointment.formattedToken ? `Token #${appointment.formattedToken}` : `Appointment #${appointment.bookingId}`;
        const cabinLabel = appointment.opdRoomNumber || req.user.cabinNumber || "OPD Cabin";

        if (appointment.userId?._id) {
            sendPushNotification(
                appointment.userId._id,
                'user',
                callNow ? `Your Turn! ${tokenLabel}` : `${tokenLabel} Added Back to Queue`,
                callNow
                    ? `${req.user.name} has recalled ${tokenLabel}. Please proceed to ${cabinLabel}.`
                    : `${tokenLabel} has been restored to the active waiting queue for ${req.user.name}.`,
                {
                    appointmentId: String(appointment._id),
                    formattedToken: String(appointment.formattedToken || ""),
                    type: "OPD_TOKEN_RECALLED"
                }
            ).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: callNow
                ? `${tokenLabel} recalled and consultation started ('In-Progress').`
                : `${tokenLabel} restored back into the active waiting queue.`,
            data: appointment
        });
    } catch (error) {
        console.error("Recall Skipped OPD Token Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 10. START IPD INPATIENT CARE (Admitted Patient on Bed — No Token Generated)
// @route   PATCH /api/clinic/doctor-panel/ipd/appointments/:id/start
// @access  Private (Clinic Doctor)
// ==========================================
const startClinicIpdPatient = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({
                success: false,
                message: "Appointment ID or bookingId is required."
            });
        }

        const { notes = "" } = req.body || {};

        const appointment = await Appointment.findOne({
            $and: [
                idCondition,
                { doctorId },
                ...(clinicId ? [{ clinicId }] : []),
                { bookingType: 'Admission' }
            ]
        });

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "IPD admission appointment not found or not assigned to you."
            });
        }

        const blockedStatuses = [
            'Discharge-Pending',
            'Completed',
            'Cancelled-By-User',
            'Cancelled-By-Doctor',
            'Cancelled-By-Clinic',
            'No-Show'
        ];
        if (blockedStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot start IPD care because admission status is '${appointment.status}'.`
            });
        }

        const now = new Date();
        appointment.status = 'In-Progress';
        appointment.startDate = appointment.startDate || now;

        if (appointment.doctorAcceptanceStatus !== 'Accepted') {
            appointment.doctorAcceptanceStatus = 'Accepted';
            appointment.doctorRespondedAt = appointment.doctorRespondedAt || now;
        }

        // Sync Bed to Occupied (without affecting other IPD beds/patients)
        if (appointment.bedId) {
            const bed = await Bed.findById(appointment.bedId);
            if (bed && bed.status !== 'Occupied') {
                bed.status = 'Occupied';
                bed.currentAppointmentId = appointment._id;
                await bed.save();

                if (bed.wardId) {
                    const freeBedsCount = await Bed.countDocuments({
                        wardId: bed.wardId,
                        status: 'Available'
                    });
                    await Ward.findByIdAndUpdate(bed.wardId, {
                        $set: { availableBeds: freeBedsCount }
                    });
                }
            }
        }

        // Log / Activate Doctor's IPD Shift in treatmentHistory
        if (!Array.isArray(appointment.treatmentHistory)) {
            appointment.treatmentHistory = [];
        }

        const openShiftForDoc = [...appointment.treatmentHistory]
            .reverse()
            .find((h) => h.toDoctorId && String(h.toDoctorId) === String(doctorId) && !h.endTime);

        if (openShiftForDoc) {
            openShiftForDoc.acceptanceStatus = 'Accepted';
            openShiftForDoc.acceptedAt = openShiftForDoc.acceptedAt || now;
            openShiftForDoc.startTime = openShiftForDoc.startTime || now;
            openShiftForDoc.durationDisplay = "Active Duty";
            if (String(notes).trim() !== "") {
                openShiftForDoc.notes = `${openShiftForDoc.notes || ''} | [IPD Care Started: ${String(notes).trim()}]`;
            }
        } else {
            appointment.treatmentHistory.push({
                fromDoctorId: null,
                toDoctorId: doctorId,
                action: 'Initial-Assignment',
                acceptanceStatus: 'Accepted',
                assignedAt: appointment.createdAt || now,
                acceptedAt: now,
                unacceptedWaitDuration: formatShiftDuration(appointment.createdAt || now, now),
                notes: String(notes).trim() || `${req.user.name} started inpatient care for ${appointment.wardName || 'IPD Ward'} (${appointment.bedNumber || 'Bed'}).`,
                timestamp: now,
                startTime: now,
                endTime: null,
                durationDisplay: "Active Duty"
            });
        }

        await appointment.save();

        // Notify Patient (Non-blocking)
        if (appointment.userId) {
            const bedLabel = appointment.bedNumber ? `Bed ${appointment.bedNumber}` : 'Ward';
            const wardLabel = appointment.wardName ? `${appointment.wardName} (${bedLabel})` : bedLabel;

            sendPushNotification(
                appointment.userId,
                'user',
                "IPD Inpatient Care Started",
                `${req.user.name} has started attending your admission (#${appointment.bookingId}) in ${wardLabel}.`,
                {
                    appointmentId: String(appointment._id),
                    bookingId: String(appointment.bookingId || ""),
                    type: "CLINIC_IPD_CARE_STARTED"
                }
            ).catch(() => {});
        }

        const populatedAdmission = await Appointment.findById(appointment._id)
            .populate('userId', 'name phone email gender age profilePic')
            .populate('doctorId', 'name speciality qualification profileImage cabinNumber dutyStatus')
            .populate('wardId', 'name type pricePerDay')
            .populate('bedId', 'bedNumber status pricePerDay')
            .lean();

        return res.status(200).json({
            success: true,
            message: `IPD inpatient care started for admission #${appointment.bookingId}. Status is now 'In-Progress'.`,
            data: populatedAdmission
        });
    } catch (error) {
        console.error("Start Clinic IPD Patient Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 11. CLINIC DOCTOR GETS ONLY REFERRED CASES ASSIGNED TO THEM
// @route   GET /api/clinic/doctor-panel/referred/appointments
// @access  Private (Clinic Doctor)
// ==========================================
const getClinicDoctorReferredCasesList = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const { status, date, search, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, parseInt(limit, 10) || 20);
        const skip = (pageNum - 1) * limitNum;

        const andConditions = [
            { doctorId: doctorId },
            {
                $or: [
                    { isReferredCase: true },
                    { referralRecordId: { $ne: null } }
                ]
            }
        ];

        if (clinicId) {
            andConditions.push({ clinicId });
        }

        if (status && String(status).trim() !== '') {
            const cleanStatus = String(status).trim();
            if (cleanStatus.toLowerCase() === 'active') {
                andConditions.push({
                    status: { $in: ['Pending', 'Clinic-Pending', 'Confirmed', 'In-Progress', 'Rescheduled'] }
                });
            } else if (cleanStatus.toLowerCase() === 'history') {
                andConditions.push({
                    status: { $in: ['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'] }
                });
            } else {
                andConditions.push({ status: cleanStatus });
            }
        }

        if (date && date !== 'all' && String(date).trim() !== '') {
            const targetMoment = String(date).toLowerCase() === 'today' ? moment() : moment(date);
            if (!targetMoment.isValid()) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid date format. Please use YYYY-MM-DD or 'today'."
                });
            }
            const dayStart = targetMoment.clone().startOf('day').toDate();
            const dayEnd = targetMoment.clone().endOf('day').toDate();

            andConditions.push({
                appointmentDate: { $gte: dayStart, $lte: dayEnd }
            });
        }

        if (search && String(search).trim() !== '') {
            const regex = new RegExp(String(search).trim(), 'i');
            andConditions.push({
                $or: [
                    { bookingId: regex },
                    { formattedToken: regex },
                    { "patients.patientName": regex },
                    { "address.name": regex },
                    { "address.phone": regex },
                    { bookingReason: regex }
                ]
            });
        }

        const query = { $and: andConditions };

        const [totalDocs, docs] = await Promise.all([
            Appointment.countDocuments(query),
            Appointment.find(query)
                .select('_id bookingId bookingType consultationType status doctorAcceptanceStatus isReferredCase referredByDoctorId referredFromAppointmentId referralRecordId appointmentDate appointmentTime tokenNumber formattedToken tokenIntervalMinutes opdRoomNumber isTokenSkipped tokenSkipCount bookingReason clinicalSummary totalAmount paymentStatus userId clinicId doctorId patients address createdAt')
                .populate('userId', 'name phone profilePic gender dob age familyMember')
                .populate('referredByDoctorId', 'name speciality cabinNumber profileImage')
                .populate('referralRecordId', 'referralCode priority reason clinicalNotes bookedAt')
                .sort({ appointmentDate: -1, isTokenSkipped: 1, tokenNumber: 1, createdAt: 1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = await Promise.all(
            docs.map(async (appt) => {
                const patientProfile = resolvePatientProfile(appt);
                const queueInfo = appt.tokenNumber ? await getOpdTokenQueueStatus(appt) : null;
                const acceptanceState = appt.doctorAcceptanceStatus || 'Pending';

                return {
                    _id: appt._id,
                    bookingId: appt.bookingId,
                    referralCode: appt.referralRecordId?.referralCode || null,
                    categoryTag: 'REFERRED',
                    bookingType: appt.bookingType,
                    isReferredCase: true,
                    priority: appt.referralRecordId?.priority || 'Routine',
                    status: appt.status,
                    doctorAcceptanceStatus: acceptanceState,
                    canRespondToAssignment: acceptanceState === 'Pending' &&
                        !['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appt.status),
                    consultationType: appt.consultationType || 'Clinic Visit',
                    appointmentDate: appt.appointmentDate ? moment(appt.appointmentDate).format('YYYY-MM-DD') : null,
                    appointmentTime: appt.appointmentTime || "",
                    tokenNumber: appt.tokenNumber || null,
                    formattedToken: appt.formattedToken || "",
                    tokenIntervalMinutes: appt.tokenIntervalMinutes || null,
                    opdRoomNumber: appt.opdRoomNumber || "",
                    isTokenSkipped: Boolean(appt.isTokenSkipped),
                    patient: {
                        name: patientProfile.patientName,
                        age: patientProfile.age,
                        gender: patientProfile.gender,
                        phone: patientProfile.phone,
                        profilePic: patientProfile.profilePic
                    },
                    referredByDoctor: appt.referredByDoctorId || null,
                    referralReason: appt.referralRecordId?.reason || appt.bookingReason || "",
                    clinicalNotesFromReferringDoctor: appt.referralRecordId?.clinicalNotes || appt.clinicalSummary?.doctorSuggestions || "",
                    paymentStatus: appt.paymentStatus || 'Pending',
                    totalAmount: appt.totalAmount || 0,
                    queueInfo,
                    createdAt: appt.createdAt
                };
            })
        );

        return res.status(200).json({
            success: true,
            category: 'REFERRED',
            totalDocs,
            totalPages: Math.ceil(totalDocs / limitNum) || 1,
            currentPage: pageNum,
            limit: limitNum,
            count: data.length,
            data
        });
    } catch (error) {
        console.error("Get Clinic Doctor Referred Cases List Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// Es api ka use nhi kiya eski jagah opd details vala karna hai
// 12. CLINIC DOCTOR GETS SINGLE REFERRED CASE FULL DETAILS BY ID
// (Without billingSummary)
// @route   GET /api/clinic/doctor-panel/referred/appointments/:id
// @access  Private (Clinic Doctor)

// ==========================================
const getClinicDoctorReferredCaseById = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id);

        if (!idCondition) {
            return res.status(400).json({
                success: false,
                message: "Appointment ID or bookingId is required."
            });
        }

        const andConditions = [
            idCondition,
            { doctorId: doctorId },
            {
                $or: [
                    { isReferredCase: true },
                    { referralRecordId: { $ne: null } }
                ]
            }
        ];

        if (clinicId) {
            andConditions.push({ clinicId });
        }

        const appointment = await Appointment.findOne({ $and: andConditions })
            .populate(
                'userId',
                'name email phone profilePic gender dob age bloodgroup height weight diabeticType sinceHowLong diabeticduration takingmedicines otherMedicalCondition conditionStatus familyHistory familyMember insuranceDetails emergencyContact userAddress'
            )
            .populate(
                'clinicId',
                'name clinicName email phoneNumber address city state country image posterimage'
            )
            .populate(
                'doctorId',
                'name email phone speciality qualification experienceYears gender profileImage signatureImage cabinNumber dutyStatus fees'
            )
            .populate(
                'referredByDoctorId',
                'name email phone speciality qualification cabinNumber profileImage'
            )
            .populate(
                'referredFromAppointmentId',
                'bookingId appointmentDate appointmentTime clinicalSummary'
            )
            .populate(
                'referralRecordId',
                'referralCode reason clinicalNotes priority bookedAt feeAmount paymentMethod paymentStatus'
            )
            .populate('prescriptionId')
            .populate('clinicPharmacyReferral.pharmacyId', 'name phone address city')
            .populate('clinicLabReferral.labId', 'name phone address city')
            .populate('admissionReferral.wardId', 'name type pricePerDay')
            .populate('admissionReferral.bedId', 'bedNumber status pricePerDay')
            .populate('admissionReferral.admissionAppointmentId', 'bookingId status wardName bedNumber')
            .populate('treatmentHistory.fromDoctorId', 'name speciality qualification profileImage phone')
            .populate('treatmentHistory.toDoctorId', 'name speciality qualification profileImage phone')
            .populate('bedsideCareTeam.doctorId', 'name speciality qualification profileImage phone dutyStatus')
            .lean();

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "Referred appointment not found or not assigned to you."
            });
        }

        const [prescriptions, referralHistoryBundle, tokenQueueStatus] = await Promise.all([
            Prescription.find({ appointmentId: appointment._id })
                .populate('doctorId', 'name speciality qualification signatureImage profileImage')
                .sort({ createdAt: -1 })
                .lean(),
            appointment.referredFromAppointmentId
                ? buildReferralChainHistory(appointment.referredFromAppointmentId)
                : Promise.resolve({
                    immediatePreviousDoctorRecord: null,
                    referralChainHistory: [],
                    previousDoctorPrescriptions: [],
                    previousMedicines: [],
                    previousLabTests: []
                }),
            appointment.tokenNumber
                ? getOpdTokenQueueStatus({
                    ...appointment,
                    clinicId: appointment.clinicId?._id || appointment.clinicId,
                    doctorId: appointment.doctorId?._id || appointment.doctorId
                })
                : Promise.resolve(null)
        ]);

        const latestPrescription = prescriptions.length > 0 ? prescriptions[0] : null;
        const resolvedPatient = resolvePatientProfile(appointment);
        const enrichedTreatmentHistory = enrichTreatmentHistory(
            appointment.treatmentHistory,
            appointment.status
        );

        const currentDoctorName = appointment.doctorId?.name || "Current Doctor";
        const currentMedicines = [];
        prescriptions.forEach((rx) => {
            if (Array.isArray(rx.medicines)) {
                rx.medicines.forEach((m) => {
                    currentMedicines.push({
                        ...m,
                        prescribedByDoctor: currentDoctorName,
                        sourceBookingId: appointment.bookingId,
                        source: 'Current-Doctor-Prescription'
                    });
                });
            }
        });
        if (appointment.clinicPharmacyReferral?.medicines?.length > 0) {
            appointment.clinicPharmacyReferral.medicines.forEach((pm) => {
                currentMedicines.push({
                    ...pm,
                    prescribedByDoctor: currentDoctorName,
                    sourceBookingId: appointment.bookingId,
                    source: 'Current-Doctor-Clinic-Pharmacy'
                });
            });
        }

        const currentLabTests = (appointment.clinicLabReferral?.tests || []).map((lt) => ({
            ...lt,
            priority: appointment.clinicLabReferral?.priority || 'Routine',
            prescribedByDoctor: currentDoctorName,
            sourceBookingId: appointment.bookingId,
            sentAt: appointment.clinicLabReferral?.sentAt || null
        }));

        const currentDoctorRecord = {
            appointmentId: appointment._id,
            bookingId: appointment.bookingId,
            status: appointment.status,
            doctor: appointment.doctorId || null,
            vitals: appointment.clinicalSummary?.vitals || null,
            clinicalSummary: appointment.clinicalSummary || null,
            prescriptions,
            prescribedMedicinesToPharmacy: appointment.clinicPharmacyReferral || null,
            prescribedLabTests: appointment.clinicLabReferral || null,
            admissionReferral: appointment.admissionReferral || null,
            secondaryOpinions: appointment.bedsideCareTeam || []
        };

        const combinedClinicalView = {
            allMedicinesHistory: [
                ...referralHistoryBundle.previousMedicines,
                ...currentMedicines
            ],
            allLabTestsHistory: [
                ...referralHistoryBundle.previousLabTests,
                ...currentLabTests
            ],
            allPrescriptionsHistory: [
                ...referralHistoryBundle.previousDoctorPrescriptions,
                ...prescriptions
            ]
        };

        const clinicalFiles = {
            prescriptionPdf: latestPrescription?.pdfUrl || null,
            dischargeSummaryPdf: appointment.clinicalSummary?.dischargeSummaryPdf || null,
            uploadedReports: appointment.clinicalSummary?.uploadedReports || [],
            insuranceDocument: appointment.insuranceDetails?.insuranceDocument || null
        };

        const acceptanceState = appointment.doctorAcceptanceStatus || 'Pending';

        return res.status(200).json({
            success: true,
            category: 'REFERRED',
            isReferredCase: true,
            data: {
                ...appointment,
                categoryTag: 'REFERRED',
                isReferredCase: true,
                tokenQueueStatus,
                resolvedPatient,
                treatmentHistory: enrichedTreatmentHistory,
                clinicalFiles,
                prescriptions,
                previousDoctorRecord: referralHistoryBundle.immediatePreviousDoctorRecord,
                previousDoctorPrescriptions: referralHistoryBundle.previousDoctorPrescriptions,
                referralChainHistory: referralHistoryBundle.referralChainHistory,
                currentDoctorRecord,
                combinedClinicalView,
                doctorPermissions: {
                    isPrimaryDoctor: true,
                    doctorAcceptanceStatus: acceptanceState,
                    canRespondToAssignment: acceptanceState === 'Pending' &&
                        !['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appointment.status)
                }
            }
        });
    } catch (error) {
        console.error("Get Clinic Doctor Referred Case By ID Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 13. PRIMARY DOCTOR TRANSFERS FULL IPD CASE TO ANOTHER CLINIC DOCTOR
// @route   POST /api/clinic/doctor-panel/ipd/appointments/:id/transfer
// @access  Private (Clinic Doctor)
// ==========================================
const transferClinicIpdPatient = async (req, res) => {
    try {
        const fromDoctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({ success: false, message: "Appointment ID is required." });
        }

        const { toDoctorId, doctorId, reason = "", priority = 'Routine' } = req.body || {};
        const targetDoctorId = toDoctorId || doctorId;

        if (!targetDoctorId || !mongoose.Types.ObjectId.isValid(targetDoctorId)) {
            return res.status(400).json({ success: false, message: "Valid toDoctorId is required." });
        }

        if (String(targetDoctorId) === String(fromDoctorId)) {
            return res.status(400).json({ success: false, message: "You cannot transfer a case to yourself." });
        }

        const [appointment, targetDoctor] = await Promise.all([
            Appointment.findOne({
                $and: [
                    idCondition,
                    { doctorId: fromDoctorId },
                    ...(clinicId ? [{ clinicId }] : []),
                    { bookingType: 'Admission' }
                ]
            }),
            Doctor.findOne({
                _id: targetDoctorId,
                ...(clinicId ? { clinicId } : {}),
                isActive: true,
                profileStatus: 'Approved'
            }).select('name speciality dutyStatus cabinNumber')
        ]);

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "Active IPD admission not found under your care."
            });
        }

        if (!targetDoctor) {
            return res.status(404).json({
                success: false,
                message: "Target clinic doctor not found or not approved."
            });
        }

        if (['Busy', 'Off Duty', 'On Leave'].includes(targetDoctor.dutyStatus)) {
            return res.status(400).json({
                success: false,
                message: `${targetDoctor.name} is currently '${targetDoctor.dutyStatus}' and unavailable for handover.`
            });
        }

        const closedStatuses = ['Discharge-Pending', 'Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (closedStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot transfer IPD case because status is '${appointment.status}'.`
            });
        }

        const now = new Date();
        appointment.pendingDoctorId = targetDoctor._id;

        if (!Array.isArray(appointment.treatmentHistory)) {
            appointment.treatmentHistory = [];
        }

        appointment.treatmentHistory.push({
            fromDoctorId,
            toDoctorId: targetDoctor._id,
            action: 'Transfer-Initiated',
            acceptanceStatus: 'Pending-Acceptance',
            assignedAt: now,
            acceptedAt: null,
            notes: reason
                ? `IPD handover requested to ${targetDoctor.name} (${priority}). Reason: ${String(reason).trim()}`
                : `IPD case handover requested to ${targetDoctor.name}.`,
            timestamp: now,
            startTime: now,
            endTime: null,
            durationDisplay: "Awaiting Handover Acceptance"
        });

        await appointment.save();

        sendPushNotification(
            targetDoctor._id,
            'doctor',
            "Incoming IPD Case Transfer Request",
            `${req.user.name} requested full IPD case transfer for #${appointment.bookingId} (${appointment.wardName || 'Ward'} - Bed ${appointment.bedNumber || ''}).`,
            {
                appointmentId: String(appointment._id),
                bookingId: String(appointment.bookingId || ""),
                type: "CLINIC_IPD_HANDOVER_REQUEST"
            }
        ).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `IPD case transfer request sent to ${targetDoctor.name}.`,
            data: appointment
        });
    } catch (error) {
        console.error("Transfer Clinic IPD Patient Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 14. TARGET DOCTOR ACCEPTS OR REJECTS INCOMING IPD CASE TRANSFER
// @route   PATCH /api/clinic/doctor-panel/ipd/appointments/:id/transfer/respond
// @access  Private (Clinic Doctor)
// ==========================================
const respondToClinicIpdTransfer = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({ success: false, message: "Appointment ID is required." });
        }

        const rawAction = String(req.body?.action || req.body?.status || '').trim().toLowerCase();
        let normalizedAction = null;
        if (['accept', 'accepted'].includes(rawAction)) normalizedAction = 'Accepted';
        else if (['reject', 'rejected', 'decline', 'declined'].includes(rawAction)) normalizedAction = 'Rejected';

        if (!normalizedAction) {
            return res.status(400).json({
                success: false,
                message: "Valid action ('Accept' or 'Reject') is required."
            });
        }

        const reason = String(req.body?.reason || req.body?.rejectionReason || req.body?.notes || '').trim();
        if (normalizedAction === 'Rejected' && !reason) {
            return res.status(400).json({
                success: false,
                message: "Rejection reason is mandatory when rejecting a case transfer."
            });
        }

        const appointment = await Appointment.findOne({
            $and: [
                idCondition,
                { pendingDoctorId: doctorId },
                ...(clinicId ? [{ clinicId }] : []),
                { bookingType: 'Admission' }
            ]
        }).populate('doctorId', 'name speciality');

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "Pending IPD transfer request not found for you."
            });
        }

        const now = new Date();
        const previousDoctorId = appointment.doctorId?._id || appointment.doctorId || null;
        const previousDoctorName = appointment.doctorId?.name || "Previous Doctor";

        if (!Array.isArray(appointment.treatmentHistory)) {
            appointment.treatmentHistory = [];
        }

        if (normalizedAction === 'Accepted') {
            let updatedTransferLog = false;

            for (let i = appointment.treatmentHistory.length - 1; i >= 0; i--) {
                const logItem = appointment.treatmentHistory[i];
                if (!logItem) continue;

                if (logItem.action === 'Transfer-Initiated' && String(logItem.toDoctorId) === String(doctorId) && !logItem.acceptedAt) {
                    const waitStr = formatShiftDuration(logItem.assignedAt || logItem.timestamp, now);
                    logItem.action = 'Transfer-Accepted';
                    logItem.acceptanceStatus = 'Accepted';
                    logItem.acceptedAt = now;
                    logItem.unacceptedWaitDuration = waitStr;
                    logItem.durationDisplay = "Active Duty";
                    logItem.notes = reason
                        ? `${logItem.notes} | [Accepted by ${req.user.name} after ${waitStr}: ${reason}]`
                        : `${logItem.notes} | [Handover accepted by ${req.user.name} after ${waitStr}]`;
                    updatedTransferLog = true;
                } else if (!logItem.endTime && String(logItem.toDoctorId) !== String(doctorId)) {
                    const startRef = logItem.acceptedAt || logItem.startTime || logItem.timestamp;
                    logItem.endTime = now;
                    logItem.acceptanceStatus = 'Completed';
                    logItem.durationDisplay = `${formatShiftDuration(startRef, now)} (Handed over to ${req.user.name})`;
                }
            }

            if (!updatedTransferLog) {
                appointment.treatmentHistory.push({
                    fromDoctorId: previousDoctorId,
                    toDoctorId: doctorId,
                    action: 'Transfer-Accepted',
                    acceptanceStatus: 'Accepted',
                    assignedAt: now,
                    acceptedAt: now,
                    unacceptedWaitDuration: "0 mins",
                    notes: reason || `Handover accepted by ${req.user.name} from ${previousDoctorName}.`,
                    timestamp: now,
                    startTime: now,
                    endTime: null,
                    durationDisplay: "Active Duty"
                });
            }

            appointment.doctorId = doctorId;
            appointment.pendingDoctorId = null;
            appointment.doctorAcceptanceStatus = 'Accepted';
            appointment.doctorRespondedAt = now;
            appointment.status = 'In-Progress';
            await appointment.save();

            Promise.allSettled([
                previousDoctorId ? sendPushNotification(
                    previousDoctorId,
                    'doctor',
                    "IPD Handover Accepted",
                    `${req.user.name} accepted your IPD transfer for case #${appointment.bookingId}.`,
                    { appointmentId: String(appointment._id), type: 'HANDOVER_ACCEPTED' }
                ) : Promise.resolve(),
                appointment.userId ? sendPushNotification(
                    appointment.userId,
                    'user',
                    "Attending Doctor Updated",
                    `${req.user.name} has taken over your inpatient care for #${appointment.bookingId}.`,
                    { appointmentId: String(appointment._id), type: 'DOCTOR_SHIFT_UPDATED' }
                ) : Promise.resolve()
            ]).catch(() => {});

            return res.status(200).json({
                success: true,
                action: 'Accepted',
                message: `IPD case transfer accepted. You are now the lead attending doctor for #${appointment.bookingId}.`,
                data: appointment
            });
        }

        // Reject transfer -> keep original primary doctor active & clear pendingDoctorId
        for (let i = appointment.treatmentHistory.length - 1; i >= 0; i--) {
            const logItem = appointment.treatmentHistory[i];
            if (logItem && logItem.action === 'Transfer-Initiated' && String(logItem.toDoctorId) === String(doctorId) && !logItem.endTime) {
                const waitStr = formatShiftDuration(logItem.assignedAt || logItem.timestamp, now);
                logItem.action = 'Transfer-Rejected';
                logItem.acceptanceStatus = 'Rejected-By-Doctor';
                logItem.endTime = now;
                logItem.unacceptedWaitDuration = waitStr;
                logItem.rejectionReason = reason;
                logItem.durationDisplay = `Declined after ${waitStr} (Reason: ${reason})`;
                logItem.notes = `${logItem.notes || ''} | [Declined by ${req.user.name}: ${reason}]`;
                break;
            }
        }

        appointment.pendingDoctorId = null;
        await appointment.save();

        if (previousDoctorId) {
            sendPushNotification(
                previousDoctorId,
                'doctor',
                "IPD Case Transfer Declined",
                `${req.user.name} declined transfer for #${appointment.bookingId}. Reason: "${reason}".`,
                { appointmentId: String(appointment._id), type: 'HANDOVER_REJECTED' }
            ).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            action: 'Rejected',
            rejectionReason: reason,
            message: `IPD case transfer declined. Case remains under ${previousDoctorName}.`,
            data: appointment
        });
    } catch (error) {
        console.error("Respond Clinic IPD Transfer Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 15. PRIMARY DOCTOR COMPLETES IPD TREATMENT (Frees Doctor & Moves to 'Discharge-Pending')
// @route   PATCH /api/clinic/doctor-panel/ipd/appointments/:id/complete
// @access  Private (Clinic Doctor — Primary Doctor Only)
// ==========================================
const completeClinicIpdCaseByDoctor = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const idCondition = buildIdCondition(req.params.id || req.body?.appointmentId);

        if (!idCondition) {
            return res.status(400).json({ success: false, message: "Appointment ID is required." });
        }

        const {
            diagnosis,
            investigation,
            treatmentResult,
            dischargeNote,
            conditionDuringAdmission,
            conditionDuringDischarge,
            dateOfSurgery
        } = req.body || {};

        const appointment = await Appointment.findOne({
            $and: [
                idCondition,
                { doctorId },
                ...(clinicId ? [{ clinicId }] : []),
                { bookingType: 'Admission' }
            ]
        }).populate('bedId', 'bedNumber pricePerDay');

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: "IPD admission not found or only the primary attending doctor can mark it complete for discharge."
            });
        }

        if (['Discharge-Pending', 'Completed'].includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `IPD case is already '${appointment.status}'.`
            });
        }

        const now = new Date();
        appointment.pendingDoctorId = null;
        if (!appointment.clinicalSummary) appointment.clinicalSummary = {};

        if (diagnosis !== undefined) appointment.clinicalSummary.diagnosis = String(diagnosis).trim();
        if (investigation !== undefined) appointment.clinicalSummary.investigation = String(investigation).trim();
        if (treatmentResult !== undefined) appointment.clinicalSummary.treatmentResult = String(treatmentResult).trim();
        if (dischargeNote !== undefined) appointment.clinicalSummary.dischargeNote = String(dischargeNote).trim();
        if (conditionDuringAdmission !== undefined) appointment.clinicalSummary.conditionDuringAdmission = String(conditionDuringAdmission).trim();
        if (conditionDuringDischarge !== undefined) appointment.clinicalSummary.conditionDuringDischarge = String(conditionDuringDischarge).trim();
        if (dateOfSurgery) appointment.clinicalSummary.dateOfSurgery = new Date(dateOfSurgery);
        appointment.clinicalSummary.dischargedAt = now;

        // Close ALL open shifts in treatmentHistory & record Discharged
        if (!Array.isArray(appointment.treatmentHistory)) {
            appointment.treatmentHistory = [];
        }

        appointment.treatmentHistory.forEach((shift) => {
            if (shift && !shift.endTime) {
                const startRef = shift.acceptedAt || shift.startTime || shift.timestamp;
                shift.endTime = now;
                shift.acceptanceStatus = 'Completed';
                shift.durationDisplay = `${formatShiftDuration(startRef, now)} (Treatment Completed)`;
            }
        });

        appointment.treatmentHistory.push({
            fromDoctorId: doctorId,
            toDoctorId: doctorId,
            action: 'Discharged',
            acceptanceStatus: 'Completed',
            assignedAt: now,
            acceptedAt: now,
            endTime: now,
            unacceptedWaitDuration: "0 mins",
            durationDisplay: "Sent to Clinic for Final Billing & Discharge",
            notes: `IPD treatment completed by ${req.user.name}. Ready for Clinic billing settlement.`,
            timestamp: now,
            startTime: now
        });

        // Close ALL open bedsideCareTeam entries so bedside doctors are also free
        if (Array.isArray(appointment.bedsideCareTeam)) {
            appointment.bedsideCareTeam.forEach((member) => {
                if (['Pending', 'Accepted', 'In-Progress'].includes(member.status)) {
                    member.status = 'Completed';
                    member.endTime = now;
                    member.durationDisplay = member.startTime
                        ? formatShiftDuration(member.startTime, now)
                        : "Completed on Discharge";
                }
            });
            appointment.markModified('bedsideCareTeam');
        }

        appointment.status = 'Discharge-Pending';
        await appointment.save();

        // Free doctor dutyStatus back to 'On Duty' if no other active In-Progress cases remain
        const otherActiveCase = await Appointment.exists({
            doctorId,
            status: 'In-Progress',
            _id: { $ne: appointment._id }
        });
        if (!otherActiveCase) {
            await Doctor.updateOne(
                { _id: doctorId, dutyStatus: 'Busy' },
                { $set: { dutyStatus: 'On Duty' } }
            );
        }

        const perDayBedPrice = Number(appointment.bedId?.pricePerDay || 500);
        const checkIn = moment(appointment.startDate || appointment.createdAt);
        const exactHours = Number(Math.max(0, moment(now).diff(checkIn) / (1000 * 60 * 60)).toFixed(1));
        const actualStayDays = Math.max(1, Math.ceil(exactHours / 24));
        const actualBedCharge = actualStayDays * perDayBedPrice;
        const depositPaid = appointment.paymentStatus === 'Paid' ? Number(appointment.totalAmount || 0) : 0;
        const doctorFee = Number(appointment.pricingBreakdown?.baseFee || 0);
        const totalBillEstimate = actualBedCharge + doctorFee;

        if (appointment.userId) {
            sendPushNotification(
                appointment.userId,
                'user',
                "IPD Treatment Completed — Ready for Discharge",
                `${req.user.name} has completed your inpatient treatment (#${appointment.bookingId}). Please visit Clinic Reception for final billing clearance.`,
                { appointmentId: String(appointment._id), bookingId: String(appointment.bookingId), type: "CLINIC_IPD_DISCHARGE_PENDING" }
            ).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: `IPD treatment completed for #${appointment.bookingId}. Case moved to 'Discharge-Pending' for Clinic final billing.`,
            billingPreview: {
                actualStayDays,
                exactStayHours: exactHours,
                bedPricePerDay: perDayBedPrice,
                actualBedCharge,
                depositAlreadyPaid: depositPaid,
                estimatedTotalBill: totalBillEstimate,
                pendingBalanceToCollect: Math.max(0, totalBillEstimate - depositPaid),
                refundDueToUser: Math.max(0, depositPaid - totalBillEstimate)
            },
            data: appointment
        });
    } catch (error) {
        console.error("Complete Clinic IPD Case Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 16. CLINIC DOCTOR GETS ONLY BEDSIDE APPOINTMENTS (OPD + IPD + EMERGENCY)
// @route   GET /api/clinic/doctor-panel/bedside/appointments
// @access  Private (Clinic Doctor)
// ==========================================
const getClinicDoctorBedsideCasesList = async (req, res) => {
    try {
        const doctorId = req.user.id;
        const clinicId = req.user.clinicId || null;
        const { category, bookingType, status, bedsideStatus, date, search, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.max(1, parseInt(limit, 10) || 20);
        const skip = (pageNum - 1) * limitNum;

        const doctorObjId = new mongoose.Types.ObjectId(doctorId);

        const andConditions = [
            { doctorId: { $ne: doctorObjId } }
        ];

        if (clinicId) {
            andConditions.push({ clinicId });
        }

        // Only cases where logged-in doctor is in bedsideCareTeam
        if (bedsideStatus && String(bedsideStatus).trim() !== '') {
            andConditions.push({
                bedsideCareTeam: {
                    $elemMatch: {
                        doctorId: doctorObjId,
                        status: String(bedsideStatus).trim()
                    }
                }
            });
        } else {
            andConditions.push({
                'bedsideCareTeam.doctorId': doctorObjId
            });
        }

        // Optional Category / BookingType Filter (OPD / IPD / EMERGENCY)
        const catFilter = String(category || bookingType || '').trim().toUpperCase();
        if (catFilter === 'OPD' || catFilter === 'APPOINTMENT') {
            andConditions.push({ bookingType: 'Appointment' });
        } else if (catFilter === 'IPD' || catFilter === 'ADMISSION') {
            andConditions.push({ bookingType: 'Admission' });
        } else if (catFilter === 'EMERGENCY') {
            andConditions.push({
                $or: [
                    { bookingType: 'Emergency' },
                    { triageLevel: 'Emergency' }
                ]
            });
        }

        // Optional Appointment Status Filter
        if (status && String(status).trim() !== '') {
            const cleanStatus = String(status).trim();
            if (cleanStatus.toLowerCase() === 'active') {
                andConditions.push({
                    status: { $in: ['Pending', 'Clinic-Pending', 'Confirmed', 'In-Progress', 'Discharge-Pending', 'Rescheduled'] }
                });
            } else if (cleanStatus.toLowerCase() === 'history') {
                andConditions.push({
                    status: { $in: ['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'] }
                });
            } else {
                andConditions.push({ status: cleanStatus });
            }
        }

        // Optional Date Filter
        if (date && date !== 'all' && String(date).trim() !== '') {
            const targetMoment = String(date).toLowerCase() === 'today' ? moment() : moment(date);
            if (!targetMoment.isValid()) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid date format. Please use YYYY-MM-DD or 'today'."
                });
            }
            const dayStart = targetMoment.clone().startOf('day').toDate();
            const dayEnd = targetMoment.clone().endOf('day').toDate();

            andConditions.push({
                $or: [
                    { appointmentDate: { $gte: dayStart, $lte: dayEnd } },
                    {
                        bookingType: { $in: ['Admission', 'Emergency'] },
                        startDate: { $lte: dayEnd },
                        endDate: { $gte: dayStart }
                    }
                ]
            });
        }

        // Optional Search Filter
        if (search && String(search).trim() !== '') {
            const regex = new RegExp(String(search).trim(), 'i');
            andConditions.push({
                $or: [
                    { bookingId: regex },
                    { "patients.patientName": regex },
                    { "address.name": regex },
                    { "address.phone": regex },
                    { wardName: regex },
                    { bedNumber: regex },
                    { bookingReason: regex }
                ]
            });
        }

        const query = { $and: andConditions };

        const [totalDocs, docs] = await Promise.all([
            Appointment.countDocuments(query),
            Appointment.find(query)
                .select('_id bookingId bookingType consultationType status doctorAcceptanceStatus triageLevel bookingReason isDoctorSelectedAlready isReferredCase referralRecordId appointmentDate appointmentTime startDate endDate stayDuration wardName bedNumber totalAmount paymentStatus userId doctorId bedsideCareTeam patients address createdAt')
                .populate('userId', 'name phone profilePic gender dob age familyMember')
                .populate('doctorId', 'name speciality cabinNumber profileImage')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = docs.map((appt) => {
            const patientProfile = resolvePatientProfile(appt);
            const myBedsideEntry = Array.isArray(appt.bedsideCareTeam)
                ? appt.bedsideCareTeam.find((m) => m.doctorId && String(m.doctorId) === String(doctorId))
                : null;

            let categoryTag = 'OPD';
            if (appt.bookingType === 'Emergency' || appt.triageLevel === 'Emergency') {
                categoryTag = 'EMERGENCY';
            } else if (appt.bookingType === 'Admission') {
                categoryTag = 'IPD';
            }

            const isClosed = ['Completed', 'Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'].includes(appt.status);

            return {
                _id: appt._id,
                bookingId: appt.bookingId,
                categoryTag,
                bookingType: appt.bookingType,
                status: appt.status,
                doctorAcceptanceStatus: appt.doctorAcceptanceStatus || 'Pending',
                isDoctorSelectedAlready: Boolean(appt.isDoctorSelectedAlready),
                isReferredCase: Boolean(appt.isReferredCase || appt.referralRecordId),
                canRespondToAssignment: Boolean(myBedsideEntry && myBedsideEntry.status === 'Pending' && !isClosed),
                isBedsideCase: true,
                bedsideDetails: myBedsideEntry ? {
                    roleType: myBedsideEntry.roleType || 'Secondary-Doctor',
                    status: myBedsideEntry.status,
                    priority: myBedsideEntry.priority,
                    requestReason: myBedsideEntry.requestReason,
                    patientConditionAtRequest: myBedsideEntry.patientConditionAtRequest,
                    requestedAt: myBedsideEntry.requestedAt,
                    respondedAt: myBedsideEntry.respondedAt,
                    canRespond: myBedsideEntry.status === 'Pending' && !isClosed
                } : null,
                primaryDoctor: appt.doctorId || null,
                patient: {
                    name: patientProfile.patientName,
                    age: patientProfile.age,
                    gender: patientProfile.gender,
                    phone: patientProfile.phone,
                    profilePic: patientProfile.profilePic
                },
                reasonForVisit: patientProfile.reasonForVisit,
                paymentStatus: appt.paymentStatus || 'Pending',
                totalAmount: appt.totalAmount || 0,
                createdAt: appt.createdAt,
                consultationType: appt.consultationType || null,
                appointmentDate: appt.appointmentDate ? moment(appt.appointmentDate).format('YYYY-MM-DD') : null,
                appointmentTime: appt.appointmentTime || null,
                wardName: appt.wardName || null,
                bedNumber: appt.bedNumber || null,
                stayDuration: appt.stayDuration || 0,
                startDate: appt.startDate ? moment(appt.startDate).format('YYYY-MM-DD') : null,
                endDate: appt.endDate ? moment(appt.endDate).format('YYYY-MM-DD') : null
            };
        });

        return res.status(200).json({
            success: true,
            category: 'BEDSIDE',
            totalDocs,
            totalPages: Math.ceil(totalDocs / limitNum) || 1,
            currentPage: pageNum,
            limit: limitNum,
            count: data.length,
            data
        });
    } catch (error) {
        console.error("Get Clinic Doctor Bedside Cases List Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
module.exports = {
    getClinicDoctorOpdList,
    getClinicDoctorOpdById,
    getClinicDoctorIpdList,
    getClinicDoctorIpdById,
    getClinicDoctorEmergencyList,
    getClinicDoctorEmergencyById,
    callNextClinicOpdToken,
    skipClinicOpdToken,
    recallSkippedClinicOpdToken,
    startClinicIpdPatient,
    getClinicDoctorReferredCasesList,
    getClinicDoctorReferredCaseById,
    transferClinicIpdPatient,
    respondToClinicIpdTransfer,
    completeClinicIpdCaseByDoctor,
    getClinicDoctorBedsideCasesList
};