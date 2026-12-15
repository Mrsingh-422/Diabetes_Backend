// controllers/clinic/clinicLabPanel/clinicLabAppointment.js

const Appointment = require('../../../models/Appointment');
const Lab = require('../../../models/Lab');
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const MasterLabTest = require('../../../models/MasterLabTest');
const MasterLabPackage = require('../../../models/MasterLabPackage');
const Driver = require('../../../models/Driver');
const DeliveryCharge = require('../../../models/DeliveryCharge');
const User = require('../../../models/User');
const { sendPushNotification } = require('../../../utils/notification');
const mongoose = require('mongoose');
const moment = require('moment');

// ==========================================
// Helper 1: Resolve Clinic-Lab Context (Only clinic-lab role allowed)
// ==========================================
const resolveLabContext = async (user) => {
    const role = String(user?.role || '').toLowerCase();

    if (role === 'clinic-lab' && user?.clinicId) {
        return {
            clinicId: user.clinicId,
            labId: user._id || user.id,
            clinicLab: user
        };
    }

    return { clinicId: null, labId: null, clinicLab: null };
};

// ==========================================
// Helper 2: Build Appointment ID Query (_id or bookingId)
// ==========================================
const buildIdQuery = (idParam) => {
    const cleanId = String(idParam || '').trim();
    if (!cleanId || ['undefined', 'null'].includes(cleanId.toLowerCase())) return null;
    return mongoose.Types.ObjectId.isValid(cleanId)
        ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] }
        : { bookingId: cleanId };
};

// ==========================================
// Helper: Extract & Normalize nameOfTest, Vial, sampleQuantity
// ==========================================
const extractLabSampleFields = (body = {}, existing = {}) => {
    const rawSampleDetails = parseJsonField(body.sampleDetails ?? body.samples, null);

    let normalizedSampleDetails = Array.isArray(existing.sampleDetails)
        ? existing.sampleDetails.map((s) => (typeof s.toObject === 'function' ? s.toObject() : { ...s }))
        : [];

    if (Array.isArray(rawSampleDetails)) {
        normalizedSampleDetails = rawSampleDetails
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
                nameOfTest: String(item.nameOfTest ?? item.testName ?? item.name ?? '').trim(),
                Vial: String(item.Vial ?? item.vial ?? '').trim(),
                sampleQuantity: String(item.sampleQuantity ?? '').trim()
            }));
    }

    const rawNameOfTest = body.nameOfTest !== undefined ? body.nameOfTest : undefined;
    const rawVial = body.Vial !== undefined ? body.Vial : body.vial;
    const rawSampleQty = body.sampleQuantity !== undefined ? body.sampleQuantity : undefined;

    let nameOfTest = rawNameOfTest !== undefined
        ? String(rawNameOfTest).trim()
        : (existing.nameOfTest || '');

    let Vial = rawVial !== undefined
        ? String(rawVial).trim()
        : (existing.Vial || '');

    let sampleQuantity = rawSampleQty !== undefined
        ? String(rawSampleQty).trim()
        : (existing.sampleQuantity || '');

    // If caller only sent sampleDetails[] array, populate top-level summary fields too
    if (normalizedSampleDetails.length > 0) {
        if (!nameOfTest && rawNameOfTest === undefined) {
            nameOfTest = normalizedSampleDetails.map((s) => s.nameOfTest).filter(Boolean).join(', ');
        }
        if (!Vial && rawVial === undefined) {
            Vial = normalizedSampleDetails.map((s) => s.Vial).filter(Boolean).join(', ');
        }
        if (!sampleQuantity && rawSampleQty === undefined) {
            sampleQuantity = normalizedSampleDetails.map((s) => s.sampleQuantity).filter(Boolean).join(', ');
        }
    }

    return {
        nameOfTest,
        Vial,
        sampleQuantity,
        sampleDetails: normalizedSampleDetails
    };
};

// ==========================================
// Helper 3: Compute Ticked Tests Amount + sampleAtHomeCharge + rapidReportCharge
// ==========================================
const computeLabTestsSubtotal = (tests = []) => {
    return (tests || []).reduce((sum, t) => {
        const isTicked = t?.isTicked !== false && t?.isAvailable !== false;
        if (!isTicked) return sum;
        return sum + (Number(t?.price) || 0);
    }, 0);
};

const computeLabGrandTotal = (
    tests = [],
    collectionType = '',
    sampleAtHomeCharge = 0,
    rapidReportCharge = 0,
    isRapidReport = false
) => {
    const testsAmount = computeLabTestsSubtotal(tests);
    const homeCharge = collectionType !== 'clinicVisit'
        ? Math.max(0, Number(sampleAtHomeCharge) || 0)
        : 0;
    const rapidCharge = (isRapidReport || Number(rapidReportCharge) > 0)
        ? Math.max(0, Number(rapidReportCharge) || 0)
        : 0;

    return {
        testsAmount,
        sampleAtHomeCharge: homeCharge,
        rapidReportCharge: rapidCharge,
        isRapidReport: rapidCharge > 0 || Boolean(isRapidReport),
        totalLabAmount: testsAmount + homeCharge + rapidCharge
    };
};


// ==========================================
// Helper 4: Safe JSON Parser & Tick Boolean Resolver
// ==========================================
const parseJsonField = (val, fallback = []) => {
    if (val === undefined || val === null) return fallback;
    if (typeof val === 'string') {
        try {
            return JSON.parse(val);
        } catch (e) {
            return fallback;
        }
    }
    return val;
};

const resolveLabTickBoolean = (item = {}, fallback = true) => {
    const raw =
        item.isTicked !== undefined
            ? item.isTicked
            : (item.isAvailable !== undefined
                ? item.isAvailable
                : (item.isSelected !== undefined ? item.isSelected : item.ticked));

    if (raw === undefined || raw === null) return fallback;
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
        const norm = raw.trim().toLowerCase();
        return norm === 'true' || norm === '1';
    }
    return Boolean(raw);
};

// ==========================================
// Helper 5: Resolve Home Collection Charge & Patient Address
// ==========================================
const resolveDefaultHomeCharge = async (labId) => {
    const config =
        (await DeliveryCharge.findOne({ vendorId: labId, vendorType: 'Lab' }).select('fixedPrice').lean()) ||
        (await DeliveryCharge.findOne({ isAdminGlobal: true, vendorType: 'Lab' }).select('fixedPrice').lean());
    return Math.max(0, Number(config?.fixedPrice || 0));
};

// ==========================================
// Helper 5: Resolve Patient Address (Supports collectionAddress, address, flat fields, string & DB fallback)
// ==========================================
const resolvePatientCollectionAddress = async (appointment, body = {}) => {
    const rawAddrInput =
        body.collectionAddress ??
        body.address ??
        body.patientAddress ??
        body.homeAddress ??
        null;

    const parsedAddr = parseJsonField(rawAddrInput, rawAddrInput);

    const fallbackName = String(appointment.address?.name || appointment.patients?.[0]?.patientName || '').trim();
    const fallbackPhone = String(appointment.address?.phone || '').trim();

    // 1. If plain string address is sent (e.g. "House 42, Sector 70, Mohali")
    if (typeof parsedAddr === 'string' && parsedAddr.trim() !== '') {
        const cleanStr = parsedAddr.trim();
        return {
            name: fallbackName,
            phone: fallbackPhone,
            houseNo: cleanStr,
            sector: '',
            landmark: '',
            city: '',
            state: '',
            country: 'India',
            pincode: '',
            addressType: 'Home',
            fullAddress: cleanStr
        };
    }

    // 2. If object address is sent in body.collectionAddress / body.address / body.patientAddress
    if (parsedAddr && typeof parsedAddr === 'object') {
        const houseNo = String(parsedAddr.houseNo || parsedAddr.street || parsedAddr.addressLine1 || parsedAddr.address || '').trim();
        const sector = String(parsedAddr.sector || parsedAddr.area || parsedAddr.addressLine2 || '').trim();
        const landmark = String(parsedAddr.landmark || '').trim();
        const city = String(parsedAddr.city || '').trim();
        const state = String(parsedAddr.state || '').trim();
        const country = String(parsedAddr.country || 'India').trim();
        const pincode = String(parsedAddr.pincode || parsedAddr.zipCode || '').trim();
        const fullAddr = String(
            parsedAddr.fullAddress ||
            [houseNo, sector, landmark, city, state, pincode].filter(Boolean).join(', ')
        ).trim();

        if (houseNo || sector || city || pincode || fullAddr) {
            return {
                name: String(parsedAddr.name || fallbackName).trim(),
                phone: String(parsedAddr.phone || fallbackPhone).trim(),
                houseNo,
                sector,
                landmark,
                city,
                state,
                country,
                pincode,
                addressType: String(parsedAddr.addressType || 'Home').trim(),
                fullAddress: fullAddr
            };
        }
    }

    // 3. If flat address fields are sent directly on req.body
    if (body.houseNo || body.sector || body.city || body.pincode || body.fullAddress) {
        const houseNo = String(body.houseNo || '').trim();
        const sector = String(body.sector || '').trim();
        const landmark = String(body.landmark || '').trim();
        const city = String(body.city || '').trim();
        const state = String(body.state || '').trim();
        const country = String(body.country || 'India').trim();
        const pincode = String(body.pincode || '').trim();
        const fullAddr = String(
            body.fullAddress ||
            [houseNo, sector, landmark, city, state, pincode].filter(Boolean).join(', ')
        ).trim();

        return {
            name: String(body.name || fallbackName).trim(),
            phone: String(body.phone || fallbackPhone).trim(),
            houseNo,
            sector,
            landmark,
            city,
            state,
            country,
            pincode,
            addressType: String(body.addressType || 'Home').trim(),
            fullAddress: fullAddr
        };
    }

    // 4. Existing clinicLabReferral.collectionAddress
    const existingReferralAddr = appointment.clinicLabReferral?.collectionAddress;
    if (
        existingReferralAddr &&
        (existingReferralAddr.houseNo || existingReferralAddr.city || existingReferralAddr.pincode || existingReferralAddr.sector || existingReferralAddr.fullAddress)
    ) {
        return existingReferralAddr;
    }

    // 5. Existing appointment.address
    const apptAddr = appointment.address;
    if (apptAddr && (apptAddr.houseNo || apptAddr.city || apptAddr.pincode || apptAddr.sector)) {
        const fullAddr = [apptAddr.houseNo, apptAddr.sector, apptAddr.landmark, apptAddr.city, apptAddr.state, apptAddr.pincode]
            .filter(Boolean)
            .join(', ');
        return {
            name: apptAddr.name || fallbackName,
            phone: apptAddr.phone || fallbackPhone,
            houseNo: apptAddr.houseNo || '',
            sector: apptAddr.sector || '',
            landmark: apptAddr.landmark || '',
            city: apptAddr.city || '',
            state: apptAddr.state || '',
            country: apptAddr.country || 'India',
            pincode: apptAddr.pincode || '',
            addressType: apptAddr.addressType || 'Home',
            fullAddress: fullAddr
        };
    }

    // 6. Fallback to User's saved userAddress[]
    if (appointment.userId) {
        const userDoc = await User.findById(appointment.userId).select('name phone userAddress').lean();
        const userAddrList = Array.isArray(userDoc?.userAddress) ? userDoc.userAddress : [];
        const chosen = userAddrList.find((a) => a.isDefault) || userAddrList[0];
        if (chosen && (chosen.houseNo || chosen.city || chosen.pincode || chosen.sector)) {
            const fullAddr = [chosen.houseNo, chosen.sector, chosen.landmark, chosen.city, chosen.state, chosen.pincode]
                .filter(Boolean)
                .join(', ');
            return {
                name: chosen.name || userDoc.name || fallbackName,
                phone: chosen.phone || userDoc.phone || fallbackPhone,
                houseNo: chosen.houseNo || '',
                sector: chosen.sector || '',
                landmark: chosen.landmark || '',
                city: chosen.city || '',
                state: chosen.state || '',
                country: chosen.country || 'India',
                pincode: chosen.pincode || '',
                addressType: chosen.addressType || 'Home',
                fullAddress: fullAddr
            };
        }
    }

    return null;
};

// ==========================================
// 1. GET CLINIC LAB TESTS & PACKAGES CATALOG
// @route   GET /api/clinic/lab-panel/tests-catalog
// @access  Private (clinic-lab)
// ==========================================
const getClinicLabTestsCatalog = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can access this endpoint.'
            });
        }

        const { search = '', category = '' } = req.query;
        const cleanSearch = String(search || '').trim();
        const cleanCategory = String(category || '').trim();

        const testQuery = { labId, isActive: { $ne: false } };
        const pkgQuery = { labId, isActive: { $ne: false } };

        if (cleanSearch) {
            const regex = new RegExp(cleanSearch, 'i');
            testQuery.$or = [{ testName: regex }, { mainCategory: regex }, { description: regex }];
            pkgQuery.$or = [{ packageName: regex }, { category: regex }, { shortDescription: regex }];
        }
        if (cleanCategory) {
            const catRegex = new RegExp(cleanCategory, 'i');
            testQuery.mainCategory = catRegex;
            pkgQuery.category = catRegex;
        }

        const [labTests, labPackages] = await Promise.all([
            LabTest.find(testQuery)
                .select('_id masterTestId testName mainCategory sampleType testType reportTime amount discountPercent discountPrice precaution')
                .sort({ testName: 1 })
                .lean(),
            LabPackage.find(pkgQuery)
                .select('_id masterPackageId packageName mainCategory category totalTestsIncluded sampleTypes reportTime mrp discountPercent offerPrice precaution')
                .sort({ packageName: 1 })
                .lean()
        ]);

        const coveredMasterTestIds = labTests.map((t) => t.masterTestId).filter(Boolean);
        const coveredMasterPkgIds = labPackages.map((p) => p.masterPackageId).filter(Boolean);

        const masterTestQuery = {
            isActive: { $ne: false },
            ...(coveredMasterTestIds.length > 0 ? { _id: { $nin: coveredMasterTestIds } } : {})
        };
        const masterPkgQuery = {
            isActive: { $ne: false },
            ...(coveredMasterPkgIds.length > 0 ? { _id: { $nin: coveredMasterPkgIds } } : {})
        };

        if (cleanSearch) {
            const regex = new RegExp(cleanSearch, 'i');
            masterTestQuery.$or = [{ testName: regex }, { mainCategory: regex }, { category: regex }];
            masterPkgQuery.$or = [{ packageName: regex }, { mainCategory: regex }, { category: regex }];
        }
        if (cleanCategory) {
            const catRegex = new RegExp(cleanCategory, 'i');
            masterTestQuery.mainCategory = catRegex;
            masterPkgQuery.category = catRegex;
        }

        const [masterTests, masterPackages] = await Promise.all([
            MasterLabTest.find(masterTestQuery)
                .select('_id testName mainCategory category sampleType pretestPreparation standardMRP')
                .sort({ testName: 1 })
                .lean(),
            MasterLabPackage.find(masterPkgQuery)
                .select('_id packageName mainCategory category tests sampleTypes reportTime preparations standardMRP')
                .sort({ packageName: 1 })
                .lean()
        ]);

        const tests = [
            ...labTests.map((t) => ({
                _id: t._id,
                testId: t._id,
                masterTestId: t.masterTestId || null,
                itemType: 'LabTest',
                name: t.testName,
                category: t.mainCategory || 'Pathology',
                sampleType: t.sampleType || 'Blood',
                reportTime: t.reportTime || '24 Hours',
                mrp: Number(t.amount || 0),
                price: Number(t.discountPrice ?? t.amount ?? 0),
                precaution: t.precaution || '',
                inClinicLab: true
            })),
            ...masterTests.map((mt) => ({
                _id: mt._id,
                testId: mt._id,
                masterTestId: mt._id,
                itemType: 'LabTest',
                name: mt.testName,
                category: mt.mainCategory || mt.category || 'Pathology',
                sampleType: mt.sampleType || 'Blood',
                reportTime: '24 Hours',
                mrp: Number(mt.standardMRP || 0),
                price: Number(mt.standardMRP || 0),
                precaution: mt.pretestPreparation || '',
                inClinicLab: false
            }))
        ];

        const packages = [
            ...labPackages.map((p) => ({
                _id: p._id,
                packageId: p._id,
                masterPackageId: p.masterPackageId || null,
                itemType: 'LabPackage',
                name: p.packageName,
                category: p.category || p.mainCategory || 'Full Body',
                totalTestsIncluded: p.totalTestsIncluded || 0,
                reportTime: p.reportTime || '24 Hours',
                mrp: Number(p.mrp || 0),
                price: Number(p.offerPrice ?? p.mrp ?? 0),
                precaution: p.precaution || '',
                inClinicLab: true
            })),
            ...masterPackages.map((mp) => ({
                _id: mp._id,
                packageId: mp._id,
                masterPackageId: mp._id,
                itemType: 'LabPackage',
                name: mp.packageName,
                category: mp.category || mp.mainCategory || 'Full Body',
                totalTestsIncluded: Array.isArray(mp.tests) ? mp.tests.length : 0,
                reportTime: mp.reportTime || '24 Hours',
                mrp: Number(mp.standardMRP || 0),
                price: Number(mp.standardMRP || 0),
                precaution: Array.isArray(mp.preparations) ? mp.preparations.join(', ') : '',
                inClinicLab: false
            }))
        ];

        return res.status(200).json({
            success: true,
            labId,
            testsCount: tests.length,
            packagesCount: packages.length,
            tests,
            packages
        });
    } catch (error) {
        console.error('Get Clinic Lab Tests Catalog Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 2. CLINIC LAB ACCEPTS OR REJECTS (WITH REASON) AN INCOMING LAB REQUEST
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/respond
// @access  Private (clinic-lab)
// ==========================================
const respondToClinicLabReferral = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can accept or reject lab requests.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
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

        const cleanReason = String(req.body?.rejectionReason || req.body?.reason || '').trim();
        if (normalizedAction === 'Rejected' && !cleanReason) {
            return res.status(400).json({
                success: false,
                message: 'Rejection reason is mandatory when rejecting a lab appointment request.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedAppointmentStatuses = ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (blockedAppointmentStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot respond because appointment is already '${appointment.status}'.`
            });
        }

        const currentReferral = appointment.clinicLabReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({
                success: false,
                message: 'No doctor-referred lab request found on this appointment.'
            });
        }

        const currentAcceptance = currentReferral.acceptanceStatus || 'Pending';

        if (normalizedAction === 'Accepted') {
            if (currentAcceptance === 'Accepted') {
                return res.status(400).json({ success: false, message: 'This lab appointment request has already been Accepted.' });
            }
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({ success: false, message: 'Cannot accept a lab request that was already Rejected/Cancelled.' });
            }
        } else {
            if (currentAcceptance === 'Rejected' || currentReferral.status === 'Cancelled') {
                return res.status(400).json({ success: false, message: 'This lab appointment request has already been Rejected.' });
            }
            if (['Sample-Collected', 'Report-Ready'].includes(currentReferral.status)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot reject request because lab status is already '${currentReferral.status}'.`
                });
            }
        }

        const now = new Date();
        const labDisplayName = clinicLab?.name || 'Clinic Lab';

        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.acceptanceStatus = normalizedAction;
        appointment.clinicLabReferral.respondedAt = now;

        if (normalizedAction === 'Accepted') {
            appointment.clinicLabReferral.rejectionReason = '';
            if (req.body?.notes !== undefined) {
                appointment.clinicLabReferral.notes = String(req.body.notes).trim();
            }
            if (!appointment.clinicLabReferral.status || appointment.clinicLabReferral.status === 'None') {
                appointment.clinicLabReferral.status = 'Sent';
            }
        } else {
            appointment.clinicLabReferral.rejectionReason = cleanReason;
            appointment.clinicLabReferral.status = 'Cancelled';
            appointment.clinicLabReferral.collectionMode = '';
            appointment.clinicLabReferral.collectionType = '';
            appointment.clinicLabReferral.sampleAtHomeCharge = 0;
            appointment.clinicLabReferral.rapidReportCharge = 0;
            appointment.clinicLabReferral.isRapidReport = false;
            appointment.clinicLabReferral.phlebotomistId = null;
            const testsAmount = computeLabTestsSubtotal(appointment.clinicLabReferral.tests || []);
            appointment.clinicLabReferral.testsAmount = testsAmount;
            appointment.clinicLabReferral.totalLabAmount = testsAmount;
        }

        await appointment.save();

        const notifyDoctorId = appointment.clinicLabReferral.sentBy || appointment.doctorId;

        Promise.allSettled([
            notifyDoctorId
                ? sendPushNotification(
                    notifyDoctorId,
                    'doctor',
                    normalizedAction === 'Accepted' ? 'Lab Request Accepted' : 'Lab Request Rejected',
                    normalizedAction === 'Accepted'
                        ? `${labDisplayName} accepted the lab test request for #${appointment.bookingId}.`
                        : `${labDisplayName} rejected the lab test request for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        rejectionReason: normalizedAction === 'Rejected' ? cleanReason : '',
                        type: normalizedAction === 'Accepted' ? 'CLINIC_LAB_ACCEPTED' : 'CLINIC_LAB_REJECTED'
                    }
                )
                : Promise.resolve(),
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    normalizedAction === 'Accepted' ? 'Lab Appointment Accepted' : 'Lab Request Declined',
                    normalizedAction === 'Accepted'
                        ? `${labDisplayName} accepted your lab test request for #${appointment.bookingId}.`
                        : `${labDisplayName} could not process your lab test request for #${appointment.bookingId}. Reason: "${cleanReason}"`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        acceptanceStatus: normalizedAction,
                        type: normalizedAction === 'Accepted' ? 'CLINIC_LAB_ACCEPTED' : 'CLINIC_LAB_REJECTED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            action: normalizedAction,
            acceptanceStatus: normalizedAction,
            rejectionReason: normalizedAction === 'Rejected' ? cleanReason : '',
            message: normalizedAction === 'Accepted'
                ? `Lab appointment request #${appointment.bookingId} accepted successfully.`
                : `Lab appointment request #${appointment.bookingId} rejected.`,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Respond To Clinic Lab Referral Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};


// ==========================================
// 3. SAMPLE COLLECTION ACTION: 'Sample-Collected' OR 'Scheduled-Later' ('clinicVisit' / 'homeCollection')
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/schedule-collection
// @access  Private (clinic-lab)
// ==========================================
const scheduleClinicLabCollection = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can schedule or update sample collection.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({ success: false, message: 'Valid appointmentId or bookingId is required.' });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found or does not belong to your clinic.' });
        }

        const blockedAppointmentStatuses = ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (blockedAppointmentStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot schedule sample collection because appointment is '${appointment.status}'.`
            });
        }

        const currentReferral = appointment.clinicLabReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({ success: false, message: 'No lab referral request found on this appointment.' });
        }
        if (currentReferral.acceptanceStatus === 'Rejected' || currentReferral.status === 'Cancelled') {
            return res.status(400).json({ success: false, message: 'Cannot schedule a Rejected/Cancelled lab request.' });
        }
        if (currentReferral.status === 'Report-Ready') {
            return res.status(400).json({ success: false, message: "Lab report is already marked as 'Report-Ready'." });
        }

        const body = req.body || {};
        const rawMode = String(body.collectionMode || body.action || 'Scheduled-Later').trim().toLowerCase();

        const now = new Date();
        const labDisplayName = clinicLab?.name || 'Clinic Lab';
        const tests = Array.isArray(currentReferral.tests) ? currentReferral.tests : [];

        // Extract nameOfTest, Vial, sampleQuantity (+ optional sampleDetails array)
        const sampleFields = extractLabSampleFields(body, currentReferral);

        if (tests.length > 0 && (sampleFields.nameOfTest || sampleFields.sampleDetails.length > 0)) {
            tests.forEach((t) => {
                const tName = String(t.name || '').trim().toLowerCase();
                const matchedDetail = sampleFields.sampleDetails.find(
                    (s) => s.nameOfTest && s.nameOfTest.toLowerCase() === tName
                );
                if (matchedDetail) {
                    t.nameOfTest = matchedDetail.nameOfTest;
                    t.Vial = matchedDetail.Vial;
                    t.sampleQuantity = matchedDetail.sampleQuantity;
                } else if (sampleFields.nameOfTest && sampleFields.nameOfTest.toLowerCase() === tName) {
                    t.nameOfTest = sampleFields.nameOfTest;
                    t.Vial = sampleFields.Vial;
                    t.sampleQuantity = sampleFields.sampleQuantity;
                }
            });
        }

        // Resolve optional rapidReportCharge
        let resolvedRapidCharge = Number(currentReferral.rapidReportCharge || 0);
        let resolvedIsRapid = Boolean(currentReferral.isRapidReport || resolvedRapidCharge > 0);
        if (body.isRapidReport === false || body.isRapidReport === 'false') {
            resolvedRapidCharge = 0;
            resolvedIsRapid = false;
        } else if (body.rapidReportCharge !== undefined && body.rapidReportCharge !== null && String(body.rapidReportCharge).trim() !== '') {
            const rc = Number(body.rapidReportCharge);
            if (Number.isNaN(rc) || rc < 0) {
                return res.status(400).json({ success: false, message: 'Invalid rapidReportCharge. Charge must be 0 or greater.' });
            }
            resolvedRapidCharge = rc;
            resolvedIsRapid = rc > 0 || body.isRapidReport === true || body.isRapidReport === 'true';
        }

        // CASE A: Immediate 'Sample-Collected' (No home visit charge)
        if (['sample-collected', 'samplecollected', 'collected', 'immediate'].includes(rawMode)) {
            const billing = computeLabGrandTotal(tests, 'clinicVisit', 0, resolvedRapidCharge, resolvedIsRapid);

            appointment.clinicLabReferral.labId = labId;
            appointment.clinicLabReferral.acceptanceStatus = 'Accepted';
            appointment.clinicLabReferral.rejectionReason = '';
            appointment.clinicLabReferral.respondedAt = currentReferral.respondedAt || now;
            appointment.clinicLabReferral.collectionMode = 'Sample-Collected';
            appointment.clinicLabReferral.collectionType = 'clinicVisit';
            appointment.clinicLabReferral.status = 'Sample-Collected';
            appointment.clinicLabReferral.sampleCollectedAt = now;
            appointment.clinicLabReferral.sampleAtHomeCharge = 0;
            appointment.clinicLabReferral.rapidReportCharge = billing.rapidReportCharge;
            appointment.clinicLabReferral.isRapidReport = billing.isRapidReport;
            appointment.clinicLabReferral.phlebotomistId = null;
            appointment.clinicLabReferral.testsAmount = billing.testsAmount;
            appointment.clinicLabReferral.totalLabAmount = billing.totalLabAmount;
            appointment.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
            appointment.clinicLabReferral.Vial = sampleFields.Vial;
            appointment.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
            appointment.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;

            if (body.notes !== undefined) {
                appointment.clinicLabReferral.notes = String(body.notes).trim();
            }

            appointment.markModified('clinicLabReferral');
            await appointment.save();

            return res.status(200).json({
                success: true,
                message: `Sample marked as 'Sample-Collected' for #${appointment.bookingId}.`,
                labBillingSummary: {
                    testsAmount: billing.testsAmount,
                    sampleAtHomeCharge: 0,
                    rapidReportCharge: billing.rapidReportCharge,
                    isRapidReport: billing.isRapidReport,
                    totalLabAmount: billing.totalLabAmount,
                    collectionMode: 'Sample-Collected',
                    collectionType: 'clinicVisit',
                    status: 'Sample-Collected',
                    nameOfTest: appointment.clinicLabReferral.nameOfTest,
                    Vial: appointment.clinicLabReferral.Vial,
                    sampleQuantity: appointment.clinicLabReferral.sampleQuantity,
                    sampleDetails: appointment.clinicLabReferral.sampleDetails
                },
                data: {
                    appointmentId: appointment._id,
                    bookingId: appointment.bookingId,
                    clinicLabReferral: appointment.clinicLabReferral
                }
            });
        }

        // CASE B: 'Scheduled-Later' -> 'clinicVisit' OR 'homeCollection'
        const rawType = String(body.collectionType || '').trim().toLowerCase();
        let resolvedCollectionType = null;
        if (['clinicvisit', 'clinic-visit', 'visit-lab', 'clinic'].includes(rawType)) {
            resolvedCollectionType = 'clinicVisit';
        } else if (['homecollection', 'home-collection', 'home'].includes(rawType)) {
            resolvedCollectionType = 'homeCollection';
        }

        if (!resolvedCollectionType) {
            return res.status(400).json({
                success: false,
                message: "For Scheduled-Later, collectionType is required ('clinicVisit' or 'homeCollection')."
            });
        }

        if (!body.scheduledDate || !body.scheduledTime) {
            return res.status(400).json({
                success: false,
                message: 'scheduledDate (YYYY-MM-DD) and scheduledTime are required when scheduling later.'
            });
        }

        const parsedDate = moment(body.scheduledDate, ['YYYY-MM-DD', moment.ISO_8601], true);
        if (!parsedDate.isValid()) {
            return res.status(400).json({
                success: false,
                message: 'Invalid scheduledDate format. Please use YYYY-MM-DD.'
            });
        }

        let resolvedHomeCharge = 0;
        let resolvedCollectionAddress = null;
        let assignedPhlebotomist = null;

        if (resolvedCollectionType === 'homeCollection') {
            resolvedCollectionAddress = await resolvePatientCollectionAddress(appointment, body);
            if (!resolvedCollectionAddress) {
                return res.status(400).json({
                    success: false,
                    message: 'Patient address is required for homeCollection. Please pass collectionAddress or address.'
                });
            }

            if (body.sampleAtHomeCharge !== undefined && body.sampleAtHomeCharge !== null && String(body.sampleAtHomeCharge).trim() !== '') {
                const chargeNum = Number(body.sampleAtHomeCharge);
                if (Number.isNaN(chargeNum) || chargeNum < 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Invalid sampleAtHomeCharge. Charge must be 0 or greater.'
                    });
                }
                resolvedHomeCharge = chargeNum;
            } else {
                resolvedHomeCharge = Number(currentReferral.sampleAtHomeCharge || 0);
            }

            if (body.phlebotomistId) {
                if (!mongoose.Types.ObjectId.isValid(body.phlebotomistId)) {
                    return res.status(400).json({ success: false, message: 'Invalid phlebotomistId format.' });
                }
                assignedPhlebotomist = await Driver.findOne({
                    _id: body.phlebotomistId,
                    vendorId: labId,
                    vendorType: 'Lab',
                    isActive: true
                }).select('_id name phone vehicleNumber vehicleType status fcmToken').lean();

                if (!assignedPhlebotomist) {
                    return res.status(404).json({
                        success: false,
                        message: 'Selected phlebotomist not found or inactive in this Clinic Lab.'
                    });
                }
            }
        }

        const billing = computeLabGrandTotal(
            tests,
            resolvedCollectionType,
            resolvedHomeCharge,
            resolvedRapidCharge,
            resolvedIsRapid
        );
        const otpCode = resolvedCollectionType === 'homeCollection'
            ? (currentReferral.homeCollectionTracking?.otp || String(Math.floor(1000 + Math.random() * 9000)))
            : null;

        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.acceptanceStatus = 'Accepted';
        appointment.clinicLabReferral.rejectionReason = '';
        appointment.clinicLabReferral.respondedAt = currentReferral.respondedAt || now;
        appointment.clinicLabReferral.status = 'Scheduled';
        appointment.clinicLabReferral.sampleCollectedAt = null;
        appointment.clinicLabReferral.collectionMode = 'Scheduled-Later';
        appointment.clinicLabReferral.collectionType = resolvedCollectionType;
        appointment.clinicLabReferral.scheduledDate = parsedDate.toDate();
        appointment.clinicLabReferral.scheduledTime = String(body.scheduledTime).trim();
        appointment.clinicLabReferral.sampleAtHomeCharge = billing.sampleAtHomeCharge;
        appointment.clinicLabReferral.rapidReportCharge = billing.rapidReportCharge;
        appointment.clinicLabReferral.isRapidReport = billing.isRapidReport;
        appointment.clinicLabReferral.testsAmount = billing.testsAmount;
        appointment.clinicLabReferral.totalLabAmount = billing.totalLabAmount;
        appointment.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
        appointment.clinicLabReferral.Vial = sampleFields.Vial;
        appointment.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
        appointment.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;

        if (resolvedCollectionType === 'homeCollection') {
            appointment.clinicLabReferral.collectionAddress = resolvedCollectionAddress;
            appointment.clinicLabReferral.phlebotomistId = assignedPhlebotomist ? assignedPhlebotomist._id : (currentReferral.phlebotomistId || null);
            appointment.clinicLabReferral.homeCollectionTracking = {
                status: assignedPhlebotomist ? 'Assigned' : 'Pending-Assignment',
                otp: otpCode,
                assignedAt: assignedPhlebotomist ? now : null,
                startedAt: null,
                arrivedAt: null,
                collectedAt: null
            };
        } else {
            appointment.clinicLabReferral.phlebotomistId = null;
            appointment.clinicLabReferral.homeCollectionTracking = {
                status: 'None',
                otp: null,
                assignedAt: null,
                startedAt: null,
                arrivedAt: null,
                collectedAt: null
            };
        }

        if (body.notes !== undefined) {
            appointment.clinicLabReferral.notes = String(body.notes).trim();
        }

        appointment.markModified('clinicLabReferral');
        await appointment.save();

        const scheduleDateDisplay = parsedDate.format('DD MMM YYYY');
        const notifyDoctorId = appointment.clinicLabReferral.sentBy || appointment.doctorId;

        Promise.allSettled([
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    resolvedCollectionType === 'homeCollection' ? 'Home Sample Collection Scheduled' : 'Clinic Lab Visit Scheduled',
                    resolvedCollectionType === 'homeCollection'
                        ? `${labDisplayName} scheduled home sample collection on ${scheduleDateDisplay} (${appointment.clinicLabReferral.scheduledTime}). Home charge: ₹${billing.sampleAtHomeCharge}. OTP: ${otpCode}`
                        : `${labDisplayName} scheduled your lab visit on ${scheduleDateDisplay} (${appointment.clinicLabReferral.scheduledTime}).`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        collectionType: resolvedCollectionType,
                        sampleAtHomeCharge: String(billing.sampleAtHomeCharge),
                        type: 'CLINIC_LAB_SCHEDULED'
                    }
                )
                : Promise.resolve(),
            notifyDoctorId
                ? sendPushNotification(
                    notifyDoctorId,
                    'doctor',
                    'Lab Sample Collection Scheduled',
                    `${labDisplayName} scheduled ${resolvedCollectionType} for #${appointment.bookingId} on ${scheduleDateDisplay} (${appointment.clinicLabReferral.scheduledTime}).`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_LAB_SCHEDULED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            message: resolvedCollectionType === 'homeCollection'
                ? `Home sample collection scheduled for #${appointment.bookingId}. sampleAtHomeCharge ₹${billing.sampleAtHomeCharge} added to lab bill.`
                : `Clinic visit sample collection scheduled for #${appointment.bookingId}.`,
            labBillingSummary: {
                testsAmount: billing.testsAmount,
                sampleAtHomeCharge: billing.sampleAtHomeCharge,
                rapidReportCharge: billing.rapidReportCharge,
                isRapidReport: billing.isRapidReport,
                totalLabAmount: billing.totalLabAmount,
                collectionMode: appointment.clinicLabReferral.collectionMode,
                collectionType: appointment.clinicLabReferral.collectionType,
                scheduledDate: parsedDate.format('YYYY-MM-DD'),
                scheduledTime: appointment.clinicLabReferral.scheduledTime,
                nameOfTest: appointment.clinicLabReferral.nameOfTest,
                Vial: appointment.clinicLabReferral.Vial,
                sampleQuantity: appointment.clinicLabReferral.sampleQuantity,
                sampleDetails: appointment.clinicLabReferral.sampleDetails,
                collectionAddress: resolvedCollectionType === 'homeCollection' ? appointment.clinicLabReferral.collectionAddress : null,
                status: appointment.clinicLabReferral.status
            },
            phlebotomist: assignedPhlebotomist || null,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                collectionAddress: resolvedCollectionType === 'homeCollection' ? appointment.clinicLabReferral.collectionAddress : null,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Schedule Clinic Lab Collection Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
// ==========================================
// 4. GET CLINIC LAB PHLEBOTOMISTS LIST (For Home Collection Assignment)
// @route   GET /api/clinic/lab-panel/phlebotomists
// @access  Private (clinic-lab)
// ==========================================
const getClinicLabPhlebotomists = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can view phlebotomists.'
            });
        }

        const { status, search } = req.query;
        const query = {
            vendorId: labId,
            vendorType: 'Lab',
            isActive: true
        };

        if (status && String(status).trim() !== '') {
            query.status = String(status).trim();
        }
        if (search && String(search).trim() !== '') {
            const regex = new RegExp(String(search).trim(), 'i');
            query.$or = [{ name: regex }, { phone: regex }, { username: regex }];
        }

        const phlebotomists = await Driver.find(query)
            .select('_id name phone alternateNumber profilePic vehicleNumber vehicleType status isOnline location')
            .sort({ status: 1, name: 1 })
            .lean();

        return res.status(200).json({
            success: true,
            count: phlebotomists.length,
            data: phlebotomists
        });
    } catch (error) {
        console.error('Get Clinic Lab Phlebotomists Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 5. ASSIGN PHLEBOTOMIST TO SCHEDULED HOME COLLECTION (+ Optional Tracking Update)
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/assign-phlebotomist
// @access  Private (clinic-lab)
// ==========================================
const assignClinicLabPhlebotomist = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can assign a phlebotomist.'
            });
        }

        const idQuery = buildIdQuery(req.params.appointmentId || req.params.id);
        const { phlebotomistId, trackingStatus, otp } = req.body || {};

        if (!idQuery) {
            return res.status(400).json({ success: false, message: 'Valid appointmentId is required.' });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found in your clinic.' });
        }

        if (appointment.clinicLabReferral?.collectionType !== 'homeCollection') {
            return res.status(400).json({
                success: false,
                message: "Phlebotomist can only be assigned when collectionType is 'homeCollection'."
            });
        }

        const now = new Date();
        let phlebotomistDoc = null;

        if (phlebotomistId) {
            if (!mongoose.Types.ObjectId.isValid(phlebotomistId)) {
                return res.status(400).json({ success: false, message: 'Invalid phlebotomistId format.' });
            }

            phlebotomistDoc = await Driver.findOne({
                _id: phlebotomistId,
                vendorId: labId,
                vendorType: 'Lab',
                isActive: true
            }).select('_id name phone vehicleNumber vehicleType status profilePic').lean();

            if (!phlebotomistDoc) {
                return res.status(404).json({
                    success: false,
                    message: 'Phlebotomist not found or inactive under this Clinic Lab.'
                });
            }

            appointment.clinicLabReferral.phlebotomistId = phlebotomistDoc._id;
            if (!appointment.clinicLabReferral.homeCollectionTracking) {
                appointment.clinicLabReferral.homeCollectionTracking = {};
            }
            appointment.clinicLabReferral.homeCollectionTracking.status = 'Assigned';
            appointment.clinicLabReferral.homeCollectionTracking.assignedAt = now;
            if (!appointment.clinicLabReferral.homeCollectionTracking.otp) {
                appointment.clinicLabReferral.homeCollectionTracking.otp = String(Math.floor(1000 + Math.random() * 9000));
            }
        }

        if (trackingStatus) {
            const allowedTrackStatuses = ['Pending-Assignment', 'Assigned', 'On-The-Way', 'Arrived', 'Sample-Collected'];
            if (!allowedTrackStatuses.includes(trackingStatus)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid trackingStatus. Allowed values: ${allowedTrackStatuses.join(', ')}`
                });
            }

            if (trackingStatus === 'Sample-Collected') {
                const storedOtp = appointment.clinicLabReferral.homeCollectionTracking?.otp;
                if (otp && storedOtp && String(otp).trim() !== String(storedOtp).trim()) {
                    return res.status(400).json({ success: false, message: 'Invalid verification OTP for sample collection.' });
                }
                appointment.clinicLabReferral.status = 'Sample-Collected';
                appointment.clinicLabReferral.sampleCollectedAt = now;
                appointment.clinicLabReferral.homeCollectionTracking.collectedAt = now;
            } else if (trackingStatus === 'On-The-Way') {
                appointment.clinicLabReferral.homeCollectionTracking.startedAt = now;
            } else if (trackingStatus === 'Arrived') {
                appointment.clinicLabReferral.homeCollectionTracking.arrivedAt = now;
            }

            appointment.clinicLabReferral.homeCollectionTracking.status = trackingStatus;
        }

        await appointment.save();

        if (phlebotomistDoc && appointment.userId) {
            sendPushNotification(
                appointment.userId,
                'user',
                'Phlebotomist Assigned for Home Collection',
                `${phlebotomistDoc.name} (${phlebotomistDoc.phone}) is assigned to collect your lab sample for #${appointment.bookingId}. OTP: ${appointment.clinicLabReferral.homeCollectionTracking?.otp || ''}`,
                {
                    appointmentId: String(appointment._id),
                    bookingId: String(appointment.bookingId || ''),
                    type: 'CLINIC_LAB_PHLEBOTOMIST_ASSIGNED'
                }
            ).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: phlebotomistDoc
                ? `Phlebotomist ${phlebotomistDoc.name} assigned for home collection on #${appointment.bookingId}.`
                : `Home collection tracking updated to '${appointment.clinicLabReferral.homeCollectionTracking?.status}'.`,
            phlebotomist: phlebotomistDoc,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Assign Clinic Lab Phlebotomist Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 6. CHANGE LAB STATUS TO 'Sample-Collected' (Preserves sampleAtHomeCharge & rapidReportCharge)
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/sample-collected
// @access  Private (clinic-lab)
// ==========================================
const markClinicLabSampleCollected = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update sample collection status.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedAppointmentStatuses = ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (blockedAppointmentStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot update sample status because appointment is '${appointment.status}'.`
            });
        }

        const currentReferral = appointment.clinicLabReferral;
        if (!currentReferral || currentReferral.status === 'None') {
            return res.status(400).json({
                success: false,
                message: 'No lab referral request found on this appointment.'
            });
        }

        if (currentReferral.acceptanceStatus === 'Rejected' || currentReferral.status === 'Cancelled') {
            return res.status(400).json({
                success: false,
                message: 'Cannot mark Sample-Collected because this lab request was Rejected/Cancelled.'
            });
        }

        if (currentReferral.status === 'Report-Ready') {
            return res.status(400).json({
                success: false,
                message: "Cannot change to 'Sample-Collected' because lab report is already 'Report-Ready'."
            });
        }

        const { isSampleCollected = true, status, notes } = req.body || {};
        const markCollected =
            status !== undefined
                ? String(status).trim() !== 'Sent'
                : (isSampleCollected === true || isSampleCollected === 'true');

        const nextStatus = markCollected ? 'Sample-Collected' : 'Sent';

        if (currentReferral.status === nextStatus && notes === undefined && req.body?.nameOfTest === undefined && req.body?.Vial === undefined && req.body?.vial === undefined && req.body?.sampleQuantity === undefined && req.body?.sampleDetails === undefined) {
            return res.status(400).json({
                success: false,
                message: `Lab status is already '${nextStatus}'.`
            });
        }

        const sampleFields = extractLabSampleFields(req.body || {}, currentReferral);

        const now = new Date();
        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.status = nextStatus;
        appointment.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
        appointment.clinicLabReferral.Vial = sampleFields.Vial;
        appointment.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
        appointment.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;

        if (nextStatus === 'Sample-Collected') {
            appointment.clinicLabReferral.acceptanceStatus = 'Accepted';
            appointment.clinicLabReferral.rejectionReason = '';
            appointment.clinicLabReferral.respondedAt = currentReferral.respondedAt || now;
            appointment.clinicLabReferral.sampleCollectedAt = now;
            if (!currentReferral.collectionMode) {
                appointment.clinicLabReferral.collectionMode = 'Sample-Collected';
            }
            if (!currentReferral.collectionType) {
                appointment.clinicLabReferral.collectionType = 'clinicVisit';
            }
            if (currentReferral.collectionType === 'homeCollection') {
                if (!appointment.clinicLabReferral.homeCollectionTracking) {
                    appointment.clinicLabReferral.homeCollectionTracking = {};
                }
                appointment.clinicLabReferral.homeCollectionTracking.status = 'Sample-Collected';
                appointment.clinicLabReferral.homeCollectionTracking.collectedAt = now;
            }
        } else {
            appointment.clinicLabReferral.sampleCollectedAt = null;
        }

        const billing = computeLabGrandTotal(
            currentReferral.tests || [],
            appointment.clinicLabReferral.collectionType || '',
            appointment.clinicLabReferral.sampleAtHomeCharge || 0,
            appointment.clinicLabReferral.rapidReportCharge || 0,
            appointment.clinicLabReferral.isRapidReport || false
        );
        appointment.clinicLabReferral.testsAmount = billing.testsAmount;
        appointment.clinicLabReferral.sampleAtHomeCharge = billing.sampleAtHomeCharge;
        appointment.clinicLabReferral.rapidReportCharge = billing.rapidReportCharge;
        appointment.clinicLabReferral.isRapidReport = billing.isRapidReport;
        appointment.clinicLabReferral.totalLabAmount = billing.totalLabAmount;

        if (notes !== undefined) {
            appointment.clinicLabReferral.notes = String(notes).trim();
        }

        appointment.markModified('clinicLabReferral');
        await appointment.save();

        const labDisplayName = clinicLab?.name || 'Clinic Lab';
        const notifyDoctorId = appointment.clinicLabReferral.sentBy || appointment.doctorId;

        if (nextStatus === 'Sample-Collected') {
            Promise.allSettled([
                appointment.userId
                    ? sendPushNotification(
                        appointment.userId,
                        'user',
                        'Lab Sample Collected',
                        `${labDisplayName} has collected your sample for appointment #${appointment.bookingId}.`,
                        {
                            appointmentId: String(appointment._id),
                            bookingId: String(appointment.bookingId || ''),
                            status: 'Sample-Collected',
                            type: 'CLINIC_LAB_SAMPLE_COLLECTED'
                        }
                    )
                    : Promise.resolve(),
                notifyDoctorId
                    ? sendPushNotification(
                        notifyDoctorId,
                        'doctor',
                        'Patient Sample Collected',
                        `${labDisplayName} collected lab sample for patient #${appointment.bookingId}.`,
                        {
                            appointmentId: String(appointment._id),
                            bookingId: String(appointment.bookingId || ''),
                            status: 'Sample-Collected',
                            type: 'CLINIC_LAB_SAMPLE_COLLECTED'
                        }
                    )
                    : Promise.resolve()
            ]).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            status: appointment.clinicLabReferral.status,
            isSampleCollected: appointment.clinicLabReferral.status === 'Sample-Collected',
            sampleCollectedAt: appointment.clinicLabReferral.sampleCollectedAt || null,
            labBillingSummary: {
                testsAmount: billing.testsAmount,
                sampleAtHomeCharge: billing.sampleAtHomeCharge,
                rapidReportCharge: billing.rapidReportCharge,
                isRapidReport: billing.isRapidReport,
                totalLabAmount: billing.totalLabAmount,
                collectionMode: appointment.clinicLabReferral.collectionMode,
                collectionType: appointment.clinicLabReferral.collectionType,
                nameOfTest: appointment.clinicLabReferral.nameOfTest,
                Vial: appointment.clinicLabReferral.Vial,
                sampleQuantity: appointment.clinicLabReferral.sampleQuantity,
                sampleDetails: appointment.clinicLabReferral.sampleDetails
            },
            message: appointment.clinicLabReferral.status === 'Sample-Collected'
                ? `Sample marked as 'Sample-Collected' for #${appointment.bookingId}.`
                : `Lab status reverted to 'Sent' for #${appointment.bookingId}.`,
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral
            }
        });
    } catch (error) {
        console.error('Mark Clinic Lab Sample Collected Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ==========================================
// 7. POST PERFORMED LAB TESTS, TICK/UNTICK, TEST NOTE, CHARGES (sampleAtHomeCharge + rapidReportCharge) & PAYMENT INFO
// @route   POST /api/clinic/lab-panel/doctor-referrals/:appointmentId/tests
// @access  Private (clinic-lab)
// ==========================================
const addOrUpdateClinicLabTests = async (req, res) => {
    try {
        const { clinicId, labId, clinicLab } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can insert or update patient tests.'
            });
        }

        const idQuery = buildIdQuery(
            req.params.appointmentId || req.params.id || req.body?.appointmentId || req.body?.bookingId
        );
        if (!idQuery) {
            return res.status(400).json({
                success: false,
                message: 'Valid appointmentId or bookingId is required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found or does not belong to your clinic.'
            });
        }

        const blockedStatuses = ['Cancelled-By-User', 'Cancelled-By-Doctor', 'Cancelled-By-Clinic', 'No-Show'];
        if (blockedStatuses.includes(appointment.status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot update lab tests because appointment status is '${appointment.status}'.`
            });
        }

        if (
            appointment.clinicLabReferral?.acceptanceStatus === 'Rejected' ||
            appointment.clinicLabReferral?.status === 'Cancelled'
        ) {
            return res.status(400).json({
                success: false,
                message: 'Cannot update tests because this lab referral request was Rejected/Cancelled.'
            });
        }

        const body = req.body || {};
        const rawTestsInput = parseJsonField(body.tests, []);

        if (!appointment.clinicLabReferral) {
            appointment.clinicLabReferral = {};
        }

        // Always read a plain JS snapshot so Mongoose nested objects never cause CastError
        const currentReferral = typeof appointment.clinicLabReferral.toObject === 'function'
            ? appointment.clinicLabReferral.toObject()
            : { ...(appointment.clinicLabReferral || {}) };

        // Extract / Preserve nameOfTest, Vial, sampleQuantity
        const sampleFields = extractLabSampleFields(body, currentReferral);

        // Payment Mode Validation ('Online' or 'Offline')
        const rawPaymentMode = body.paymentMode !== undefined ? body.paymentMode : body.paymentMethod;
        let resolvedPaymentMode = currentReferral.paymentMode || '';
        if (rawPaymentMode !== undefined && rawPaymentMode !== null && String(rawPaymentMode).trim() !== '') {
            const cleanMode = String(rawPaymentMode).trim().toLowerCase();
            if (cleanMode === 'online') resolvedPaymentMode = 'Online';
            else if (cleanMode === 'offline') resolvedPaymentMode = 'Offline';
            else {
                return res.status(400).json({
                    success: false,
                    message: "Invalid paymentMode. Allowed values: 'Online' or 'Offline'."
                });
            }
        }

        const rawPaymentNote =
            body.paymentNotemessage !== undefined
                ? body.paymentNotemessage
                : (body.paymentNoteMessage !== undefined ? body.paymentNoteMessage : body.paymentNote);

        const resolvedPaymentNotemessage =
            rawPaymentNote !== undefined && rawPaymentNote !== null
                ? String(rawPaymentNote).trim()
                : (currentReferral.paymentNotemessage || '');

        let finalTests = Array.isArray(currentReferral.tests)
            ? currentReferral.tests.map((t) => (typeof t.toObject === 'function' ? t.toObject() : { ...t }))
            : [];

        if (!Array.isArray(rawTestsInput) || (rawTestsInput.length === 0 && finalTests.length === 0)) {
            return res.status(400).json({
                success: false,
                message: 'Please provide at least one test in tests[] array.'
            });
        }

        // Non-destructive upsert: existing doctor-referred tests are NEVER deleted
        for (const item of rawTestsInput) {
            if (!item || typeof item !== 'object') continue;

            const entryId = item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null;
            const reqTestId = item.testId && mongoose.Types.ObjectId.isValid(item.testId) ? String(item.testId) : null;
            const reqPkgId = item.packageId && mongoose.Types.ObjectId.isValid(item.packageId) ? String(item.packageId) : null;
            const reqName = String(item.name || item.testName || '').trim();

            const matchIndex = finalTests.findIndex((existing) => {
                if (entryId && existing._id && String(existing._id) === entryId) return true;
                if (reqTestId && existing.testId && String(existing.testId) === reqTestId) return true;
                if (reqPkgId && existing.packageId && String(existing.packageId) === reqPkgId) return true;
                return existing.name && reqName && existing.name.trim().toLowerCase() === reqName.toLowerCase();
            });

            const existingTest = matchIndex !== -1 ? finalTests[matchIndex] : null;

            const hasExplicitPrice = item.price !== undefined && item.price !== null && String(item.price).trim() !== '';
            const explicitPrice = hasExplicitPrice ? Number(item.price) : null;

            if (hasExplicitPrice && (Number.isNaN(explicitPrice) || explicitPrice < 0)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid price for test '${reqName || existingTest?.name || 'Unknown'}'. Price must be 0 or greater.`
                });
            }

            const isTickedVal = resolveLabTickBoolean(
                item,
                existingTest ? (existingTest.isTicked !== false && existingTest.isAvailable !== false) : true
            );

            const itemTestNote = item.testNote !== undefined
                ? String(item.testNote).trim()
                : (existingTest?.testNote || '');

            const itemNameOfTest = item.nameOfTest !== undefined
                ? String(item.nameOfTest).trim()
                : (existingTest?.nameOfTest || '');

            const rawItemVial = item.Vial !== undefined ? item.Vial : item.vial;
            const itemVial = rawItemVial !== undefined
                ? String(rawItemVial).trim()
                : (existingTest?.Vial || '');

            const itemSampleQuantity = item.sampleQuantity !== undefined
                ? String(item.sampleQuantity).trim()
                : (existingTest?.sampleQuantity || '');

            if (reqPkgId || (existingTest && existingTest.packageId && !reqTestId)) {
                const lookupPkgId = reqPkgId || String(existingTest.packageId);
                const pkg = mongoose.Types.ObjectId.isValid(lookupPkgId)
                    ? await LabPackage.findById(lookupPkgId).select('packageName offerPrice mrp precaution').lean()
                    : null;
                const masterPkg = !pkg && mongoose.Types.ObjectId.isValid(lookupPkgId)
                    ? await MasterLabPackage.findById(lookupPkgId).select('packageName standardMRP').lean()
                    : null;

                const resolvedName = reqName || existingTest?.name || pkg?.packageName || masterPkg?.packageName || '';
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined
                        ? Number(existingTest.price)
                        : Number(pkg?.offerPrice ?? pkg?.mrp ?? masterPkg?.standardMRP ?? 0));

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: null,
                    packageId: pkg ? pkg._id : (existingTest?.packageId || null),
                    itemType: 'LabPackage',
                    name: resolvedName,
                    nameOfTest: itemNameOfTest,
                    Vial: itemVial,
                    sampleQuantity: itemSampleQuantity,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions ?? pkg?.precaution ?? '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            } else if (reqTestId || (existingTest && existingTest.testId)) {
                const lookupTestId = reqTestId || String(existingTest.testId);
                const testDoc = mongoose.Types.ObjectId.isValid(lookupTestId)
                    ? await LabTest.findById(lookupTestId).select('testName discountPrice amount precaution').lean()
                    : null;
                const masterTest = !testDoc && mongoose.Types.ObjectId.isValid(lookupTestId)
                    ? await MasterLabTest.findById(lookupTestId).select('testName standardMRP pretestPreparation').lean()
                    : null;

                const resolvedName = reqName || existingTest?.name || testDoc?.testName || masterTest?.testName || '';
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined
                        ? Number(existingTest.price)
                        : Number(testDoc?.discountPrice ?? testDoc?.amount ?? masterTest?.standardMRP ?? 0));

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: testDoc ? testDoc._id : (existingTest?.testId || null),
                    packageId: null,
                    itemType: 'LabTest',
                    name: resolvedName,
                    nameOfTest: itemNameOfTest,
                    Vial: itemVial,
                    sampleQuantity: itemSampleQuantity,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions ?? testDoc?.precaution ?? masterTest?.pretestPreparation ?? '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            } else {
                const resolvedName = reqName || existingTest?.name || '';
                if (!resolvedName) continue;

                const cleanItemType = ['LabTest', 'LabPackage', 'Manual'].includes(item.itemType)
                    ? item.itemType
                    : (existingTest?.itemType || 'Manual');

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : (existingTest?.price !== undefined ? Number(existingTest.price) : 0);

                const updatedEntry = {
                    ...(existingTest || {}),
                    testId: existingTest?.testId || null,
                    packageId: existingTest?.packageId || null,
                    itemType: cleanItemType,
                    name: resolvedName,
                    nameOfTest: itemNameOfTest,
                    Vial: itemVial,
                    sampleQuantity: itemSampleQuantity,
                    price: resolvedPrice,
                    instructions: String(item.instructions !== undefined ? item.instructions : (existingTest?.instructions || '')).trim(),
                    isAvailable: isTickedVal,
                    isTicked: isTickedVal,
                    testNote: itemTestNote
                };

                if (matchIndex !== -1) finalTests[matchIndex] = updatedEntry;
                else finalTests.push(updatedEntry);
            }
        }

        const tickedTests = finalTests.filter((t) => t.isTicked !== false && t.isAvailable !== false);
        const untickedTests = finalTests.filter((t) => t.isTicked === false || t.isAvailable === false);

        // Resolve collectionType (allows optional override)
        let resolvedCollectionType = currentReferral.collectionType || '';
        if (body.collectionType && ['clinicVisit', 'homeCollection'].includes(String(body.collectionType).trim())) {
            resolvedCollectionType = String(body.collectionType).trim();
        }

        // Resolve sampleAtHomeCharge (POST directly or preserve existing; 0 if clinicVisit)
        let resolvedHomeCharge = resolvedCollectionType !== 'clinicVisit'
            ? Number(currentReferral.sampleAtHomeCharge || 0)
            : 0;

        if (body.sampleAtHomeCharge !== undefined && body.sampleAtHomeCharge !== null && String(body.sampleAtHomeCharge).trim() !== '') {
            const c = Number(body.sampleAtHomeCharge);
            if (Number.isNaN(c) || c < 0) {
                return res.status(400).json({ success: false, message: 'Invalid sampleAtHomeCharge. Charge must be 0 or greater.' });
            }
            if (resolvedCollectionType === 'clinicVisit') {
                resolvedHomeCharge = 0;
            } else {
                resolvedHomeCharge = c;
                if (c > 0 && !resolvedCollectionType) {
                    resolvedCollectionType = 'homeCollection';
                }
            }
        }

        // Resolve rapidReportCharge (POST directly or preserve existing)
        let resolvedRapidCharge = Number(currentReferral.rapidReportCharge || 0);
        let resolvedIsRapid = Boolean(currentReferral.isRapidReport || resolvedRapidCharge > 0);

        if (body.isRapidReport === false || body.isRapidReport === 'false') {
            resolvedRapidCharge = 0;
            resolvedIsRapid = false;
        } else if (body.rapidReportCharge !== undefined && body.rapidReportCharge !== null && String(body.rapidReportCharge).trim() !== '') {
            const r = Number(body.rapidReportCharge);
            if (Number.isNaN(r) || r < 0) {
                return res.status(400).json({ success: false, message: 'Invalid rapidReportCharge. Charge must be 0 or greater.' });
            }
            resolvedRapidCharge = r;
            resolvedIsRapid = r > 0 || body.isRapidReport === true || body.isRapidReport === 'true';
        }

        const billing = computeLabGrandTotal(
            finalTests,
            resolvedCollectionType,
            resolvedHomeCharge,
            resolvedRapidCharge,
            resolvedIsRapid
        );

        const rawTopTestNote = body.testNote !== undefined ? body.testNote : (body.labNote !== undefined ? body.labNote : body.unavailableNote);
        const resolvedTopTestNote = rawTopTestNote !== undefined
            ? String(rawTopTestNote).trim()
            : (currentReferral.testNote || '');

        const allowedPriorities = ['Routine', 'Urgent', 'Emergency'];
        const cleanPriority = body.priority && allowedPriorities.includes(body.priority)
            ? body.priority
            : (currentReferral.priority && allowedPriorities.includes(currentReferral.priority) ? currentReferral.priority : 'Routine');

        const allowedLabStatuses = ['Sent', 'Scheduled', 'Sample-Collected', 'Report-Ready'];
        let cleanStatus = currentReferral.status;
        if (body.status && allowedLabStatuses.includes(body.status)) {
            cleanStatus = body.status;
        } else if (!cleanStatus || ['None', 'Cancelled'].includes(cleanStatus)) {
            cleanStatus = tickedTests.length > 0 ? 'Sample-Collected' : 'Sent';
        }

        const mergedNotes = body.notes !== undefined
            ? String(body.notes).trim()
            : (currentReferral.notes || '');

        const now = new Date();
        const allowedPayStatuses = ['Pending', 'Paid'];
        const resolvedPaymentStatus =
            body.paymentStatus && allowedPayStatuses.includes(body.paymentStatus)
                ? body.paymentStatus
                : (resolvedPaymentMode ? 'Paid' : (currentReferral.paymentStatus || 'Pending'));

        const resolvedPaidAt = resolvedPaymentStatus === 'Paid' ? (currentReferral.paidAt || now) : null;

        const validPrescriptionId =
            body.prescriptionId && mongoose.Types.ObjectId.isValid(body.prescriptionId)
                ? body.prescriptionId
                : (currentReferral.prescriptionId || appointment.prescriptionId || null);

        // Mutate properties directly so collectionAddress & homeCollectionTracking keep valid Mongoose structures
        appointment.clinicLabReferral.labId = labId;
        appointment.clinicLabReferral.tests = finalTests;
        appointment.clinicLabReferral.nameOfTest = sampleFields.nameOfTest;
        appointment.clinicLabReferral.Vial = sampleFields.Vial;
        appointment.clinicLabReferral.sampleQuantity = sampleFields.sampleQuantity;
        appointment.clinicLabReferral.sampleDetails = sampleFields.sampleDetails;
        appointment.clinicLabReferral.notes = mergedNotes;
        appointment.clinicLabReferral.testNote = resolvedTopTestNote;
        appointment.clinicLabReferral.priority = cleanPriority;
        appointment.clinicLabReferral.status = cleanStatus;
        appointment.clinicLabReferral.acceptanceStatus = 'Accepted';
        appointment.clinicLabReferral.rejectionReason = '';
        appointment.clinicLabReferral.respondedAt = currentReferral.respondedAt || now;
        appointment.clinicLabReferral.sampleCollectedAt = currentReferral.sampleCollectedAt || null;
        appointment.clinicLabReferral.collectionMode = currentReferral.collectionMode || '';
        appointment.clinicLabReferral.collectionType = resolvedCollectionType;
        appointment.clinicLabReferral.scheduledDate = currentReferral.scheduledDate || null;
        appointment.clinicLabReferral.scheduledTime = currentReferral.scheduledTime || '';
        appointment.clinicLabReferral.sampleAtHomeCharge = billing.sampleAtHomeCharge;
        appointment.clinicLabReferral.rapidReportCharge = billing.rapidReportCharge;
        appointment.clinicLabReferral.isRapidReport = billing.isRapidReport;
        appointment.clinicLabReferral.testsAmount = billing.testsAmount;
        appointment.clinicLabReferral.paymentMode = resolvedPaymentMode;
        appointment.clinicLabReferral.paymentNotemessage = resolvedPaymentNotemessage;
        appointment.clinicLabReferral.paymentStatus = resolvedPaymentStatus;
        appointment.clinicLabReferral.totalLabAmount = billing.totalLabAmount;
        appointment.clinicLabReferral.paidAt = resolvedPaidAt;
        appointment.clinicLabReferral.sentAt = currentReferral.sentAt || now;
        appointment.clinicLabReferral.sentBy = currentReferral.sentBy || appointment.doctorId || null;
        if (validPrescriptionId) {
            appointment.clinicLabReferral.prescriptionId = validPrescriptionId;
        }
        appointment.markModified('clinicLabReferral');

        if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
        appointment.clinicalSummary.investigation = finalTests.map((t) => t.name).join(', ');

        const incomingFiles = [];
        if (req.file) incomingFiles.push(`/uploads/doctor_reports/${req.file.filename}`);
        if (Array.isArray(req.files) && req.files.length > 0) {
            req.files.forEach((f) => incomingFiles.push(`/uploads/doctor_reports/${f.filename}`));
        }
        const bodyReports = parseJsonField(body.uploadedReports, []);
        if (Array.isArray(bodyReports)) {
            bodyReports.forEach((r) => {
                if (r && typeof r === 'string') incomingFiles.push(r.trim());
            });
        }
        if (incomingFiles.length > 0) {
            const existingReports = Array.isArray(appointment.clinicalSummary.uploadedReports)
                ? appointment.clinicalSummary.uploadedReports
                : [];
            appointment.clinicalSummary.uploadedReports = Array.from(new Set([...existingReports, ...incomingFiles]));
        }

        await appointment.save();

        const labDisplayName = clinicLab?.name || 'Clinic Lab';

        Promise.allSettled([
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    'Lab Tests Updated',
                    `${labDisplayName} confirmed ${tickedTests.length} of ${finalTests.length} test(s) (Total: ₹${billing.totalLabAmount}) on #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_LAB_TESTS_UPDATED'
                    }
                )
                : Promise.resolve(),
            appointment.doctorId
                ? sendPushNotification(
                    appointment.doctorId,
                    'doctor',
                    'Lab Test Details Updated',
                    `${labDisplayName} marked ${tickedTests.length} available & ${untickedTests.length} unavailable test(s) for #${appointment.bookingId}.`,
                    {
                        appointmentId: String(appointment._id),
                        bookingId: String(appointment.bookingId || ''),
                        type: 'CLINIC_LAB_TESTS_UPDATED'
                    }
                )
                : Promise.resolve()
        ]).catch(() => {});

        return res.status(200).json({
            success: true,
            message: `Lab tests availability, note, prices & payment details saved successfully for #${appointment.bookingId}.`,
            labBillingSummary: {
                totalTestsCount: finalTests.length,
                availableTestsCount: tickedTests.length,
                unavailableTestsCount: untickedTests.length,
                testsAmount: billing.testsAmount,
                sampleAtHomeCharge: billing.sampleAtHomeCharge,
                rapidReportCharge: billing.rapidReportCharge,
                isRapidReport: billing.isRapidReport,
                totalLabAmount: billing.totalLabAmount,
                collectionMode: appointment.clinicLabReferral.collectionMode,
                collectionType: appointment.clinicLabReferral.collectionType,
                nameOfTest: appointment.clinicLabReferral.nameOfTest,
                Vial: appointment.clinicLabReferral.Vial,
                sampleQuantity: appointment.clinicLabReferral.sampleQuantity,
                sampleDetails: appointment.clinicLabReferral.sampleDetails,
                testNote: appointment.clinicLabReferral.testNote,
                paymentMode: appointment.clinicLabReferral.paymentMode,
                paymentStatus: appointment.clinicLabReferral.paymentStatus,
                paymentNotemessage: appointment.clinicLabReferral.paymentNotemessage,
                paidAt: appointment.clinicLabReferral.paidAt,
                status: appointment.clinicLabReferral.status,
                acceptanceStatus: appointment.clinicLabReferral.acceptanceStatus,
                priority: appointment.clinicLabReferral.priority
            },
            data: {
                appointmentId: appointment._id,
                bookingId: appointment.bookingId,
                clinicLabReferral: appointment.clinicLabReferral,
                clinicalSummary: appointment.clinicalSummary
            }
        });
    } catch (error) {
        console.error('Add Or Update Clinic Lab Tests Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
// ==========================================
// 8. TICK / UNTICK SINGLE LAB TEST AVAILABILITY + TEST NOTE (NO DELETE)
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/tests/:testEntryId/availability
// @access  Private (clinic-lab)
// ==========================================
const toggleClinicLabTestAvailability = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update test availability.'
            });
        }

        const idQuery = buildIdQuery(req.params.appointmentId || req.params.id);
        const targetTestId = String(req.params.testEntryId || req.body?.testEntryId || '').trim();

        if (!idQuery || !targetTestId) {
            return res.status(400).json({
                success: false,
                message: 'appointmentId and testEntryId are required.'
            });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] })
            .select('_id clinicLabReferral')
            .lean();

        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found in your clinic.'
            });
        }

        const existingReferral = appointment.clinicLabReferral || {};
        const tests = Array.isArray(existingReferral.tests) ? existingReferral.tests : [];

        const matchIndex = tests.findIndex(
            (t) =>
                (t?._id && String(t._id) === targetTestId) ||
                (t?.testId && String(t.testId) === targetTestId) ||
                (t?.packageId && String(t.packageId) === targetTestId)
        );

        if (matchIndex === -1) {
            return res.status(404).json({
                success: false,
                message: 'Lab test entry not found on this appointment.'
            });
        }

        const targetItem = tests[matchIndex];
        const body = req.body || {};

        const rawTick =
            body.isTicked !== undefined
                ? body.isTicked
                : (body.isAvailable !== undefined
                    ? body.isAvailable
                    : (body.isSelected !== undefined ? body.isSelected : body.ticked));

        let nextTickState;
        if (rawTick === undefined || rawTick === null) {
            nextTickState = !(targetItem.isTicked !== false && targetItem.isAvailable !== false);
        } else if (typeof rawTick === 'boolean') {
            nextTickState = rawTick;
        } else if (typeof rawTick === 'string') {
            const norm = rawTick.trim().toLowerCase();
            nextTickState = norm === 'true' || norm === '1';
        } else {
            nextTickState = Boolean(rawTick);
        }

        let updatedPrice = Number(targetItem.price) || 0;
        if (body.price !== undefined && body.price !== null && String(body.price).trim() !== '') {
            const p = Number(body.price);
            if (Number.isNaN(p) || p < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Invalid price. Price must be 0 or greater.'
                });
            }
            updatedPrice = p;
        }

        const updatedTests = tests.map((t, idx) => {
            if (idx !== matchIndex) return t;
            return {
                ...t,
                isTicked: nextTickState,
                isAvailable: nextTickState,
                price: updatedPrice,
                testNote: body.testNote !== undefined ? String(body.testNote).trim() : (t.testNote || '')
            };
        });

        const billing = computeLabGrandTotal(
            updatedTests,
            existingReferral.collectionType || '',
            existingReferral.sampleAtHomeCharge || 0,
            existingReferral.rapidReportCharge || 0,
            existingReferral.isRapidReport || false
        );

        const updatedOverallTestNote =
            body.overallTestNote !== undefined
                ? String(body.overallTestNote).trim()
                : (existingReferral.testNote || '');

        const updatedAppt = await Appointment.findOneAndUpdate(
            { _id: appointment._id },
            {
                $set: {
                    'clinicLabReferral.labId': labId,
                    'clinicLabReferral.tests': updatedTests,
                    'clinicLabReferral.testsAmount': billing.testsAmount,
                    'clinicLabReferral.sampleAtHomeCharge': billing.sampleAtHomeCharge,
                    'clinicLabReferral.rapidReportCharge': billing.rapidReportCharge,
                    'clinicLabReferral.isRapidReport': billing.isRapidReport,
                    'clinicLabReferral.totalLabAmount': billing.totalLabAmount,
                    'clinicLabReferral.testNote': updatedOverallTestNote
                }
            },
            { new: true }
        )
            .select('clinicLabReferral')
            .lean();

        const savedReferral = updatedAppt?.clinicLabReferral || {};
        const savedTests = Array.isArray(savedReferral.tests) ? savedReferral.tests : updatedTests;
        const tickedCount = savedTests.filter((t) => t.isTicked !== false && t.isAvailable !== false).length;

        return res.status(200).json({
            success: true,
            message: `${targetItem.name} marked as ${nextTickState ? 'Available (Ticked)' : 'Not Available (Unticked)'}.`,
            labBillingSummary: {
                totalTestsCount: savedTests.length,
                availableTestsCount: tickedCount,
                unavailableTestsCount: savedTests.length - tickedCount,
                testsAmount: billing.testsAmount,
                sampleAtHomeCharge: billing.sampleAtHomeCharge,
                rapidReportCharge: billing.rapidReportCharge,
                isRapidReport: billing.isRapidReport,
                totalLabAmount: billing.totalLabAmount,
                testNote: savedReferral.testNote || '',
                status: savedReferral.status || 'Sent'
            },
            data: savedReferral
        });
    } catch (error) {
        console.error('Toggle Clinic Lab Test Availability Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};
// ==========================================
// 9. UPDATE LAB STATUS & UPLOAD REPORTS
// @route   PATCH /api/clinic/lab-panel/doctor-referrals/:appointmentId/status
// @access  Private (clinic-lab)
// ==========================================
const updateClinicLabStatusAndReports = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can update status.'
            });
        }

        const idQuery = buildIdQuery(req.params.appointmentId || req.params.id);
        if (!idQuery) {
            return res.status(400).json({ success: false, message: 'appointmentId is required.' });
        }

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({ success: false, message: 'Appointment not found in your clinic.' });
        }

        const { status, notes } = req.body || {};
        const allowedStatuses = ['Sent', 'Scheduled', 'Sample-Collected', 'Report-Ready', 'Cancelled'];

        if (status && !allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid lab status. Allowed values: ${allowedStatuses.join(', ')}`
            });
        }

        if (!appointment.clinicLabReferral) {
            appointment.clinicLabReferral = { tests: [] };
        }

        const now = new Date();
        appointment.clinicLabReferral.labId = labId;
        if (status) {
            appointment.clinicLabReferral.status = status;
            if (status === 'Sample-Collected') {
                appointment.clinicLabReferral.sampleCollectedAt = appointment.clinicLabReferral.sampleCollectedAt || now;
                if (appointment.clinicLabReferral.collectionType === 'homeCollection') {
                    if (!appointment.clinicLabReferral.homeCollectionTracking) appointment.clinicLabReferral.homeCollectionTracking = {};
                    appointment.clinicLabReferral.homeCollectionTracking.status = 'Sample-Collected';
                    appointment.clinicLabReferral.homeCollectionTracking.collectedAt = now;
                }
            }
        }
        if (notes !== undefined) appointment.clinicLabReferral.notes = String(notes).trim();

        const uploadedPaths = [];
        if (req.file) uploadedPaths.push(`/uploads/doctor_reports/${req.file.filename}`);
        if (Array.isArray(req.files) && req.files.length > 0) {
            req.files.forEach((f) => uploadedPaths.push(`/uploads/doctor_reports/${f.filename}`));
        }
        if (uploadedPaths.length > 0) {
            if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
            const prevReports = Array.isArray(appointment.clinicalSummary.uploadedReports)
                ? appointment.clinicalSummary.uploadedReports
                : [];
            appointment.clinicalSummary.uploadedReports = Array.from(new Set([...prevReports, ...uploadedPaths]));
            if (!status) {
                appointment.clinicLabReferral.status = 'Report-Ready';
            }
        }

        if (appointment.clinicLabReferral.status === 'Report-Ready') {
            appointment.clinicLabReferral.reportIsReady = true;
            appointment.clinicLabReferral.reportReadyAt = appointment.clinicLabReferral.reportReadyAt || now;
        }

        await appointment.save();

        if (appointment.clinicLabReferral.status === 'Report-Ready') {
            Promise.allSettled([
                appointment.userId
                    ? sendPushNotification(
                        appointment.userId,
                        'user',
                        'Lab Report Ready',
                        `Your lab test report for appointment #${appointment.bookingId} is ready.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_LAB_REPORT_READY' }
                    )
                    : Promise.resolve(),
                appointment.doctorId
                    ? sendPushNotification(
                        appointment.doctorId,
                        'doctor',
                        'Lab Report Ready',
                        `Lab report for patient #${appointment.bookingId} is now ready.`,
                        { appointmentId: String(appointment._id), type: 'CLINIC_LAB_REPORT_READY' }
                    )
                    : Promise.resolve()
            ]).catch(() => {});
        }

        return res.status(200).json({
            success: true,
            message: `Lab status updated to '${appointment.clinicLabReferral.status}'.`,
            data: {
                clinicLabReferral: appointment.clinicLabReferral,
                uploadedReports: appointment.clinicalSummary?.uploadedReports || []
            }
        });
    } catch (error) {
        console.error('Update Clinic Lab Status Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};



module.exports = {
    getClinicLabTestsCatalog,
    respondToClinicLabReferral,
    scheduleClinicLabCollection,
    getClinicLabPhlebotomists,
    assignClinicLabPhlebotomist,
    markClinicLabSampleCollected,
    addOrUpdateClinicLabTests,
    toggleClinicLabTestAvailability,
    updateClinicLabStatusAndReports,

};