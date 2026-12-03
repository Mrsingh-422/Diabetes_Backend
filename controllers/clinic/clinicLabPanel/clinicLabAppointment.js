// controllers/clinic/clinicLabPanel/clinicLabAppointment.js

const Appointment = require('../../../models/Appointment');
const Lab = require('../../../models/Lab');
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const MasterLabTest = require('../../../models/MasterLabTest');
const MasterLabPackage = require('../../../models/MasterLabPackage');
const { sendPushNotification } = require('../../../utils/notification');
const mongoose = require('mongoose');

// ==========================================
// Helper 1: Resolve Clinic & Clinic-Lab Context (Handles both Clinic & clinic-lab tokens safely)
// ==========================================
const resolveLabContext = async (user) => {
    const modelName = user?.constructor?.modelName || '';
    const role = String(user?.role || '').toLowerCase();

    // Case 1: Logged-in as Clinic (Clinic schema does not store a 'role' field)
    if (modelName === 'Clinic' || role === 'clinic') {
        const clinicId = user._id || user.id;
        const clinicLab = await Lab.findOne({ clinicId, isClinic: true })
            .select('_id name clinicId isClinic isActive')
            .lean();

        return {
            clinicId,
            labId: clinicLab?._id || null,
            clinicLab
        };
    }

    // Case 2: Logged-in as Clinic-Lab
    if (role === 'clinic-lab' || (user?.isClinic && user?.clinicId)) {
        return {
            clinicId: user.clinicId || null,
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
// Helper 3: Compute Lab Total Amount
// ==========================================
const computeLabTotalAmount = (tests = []) => {
    return (tests || []).reduce((sum, t) => sum + (Number(t?.price) || 0), 0);
};

// ==========================================
// Helper 4: Safe JSON Parser (Supports both JSON & FormData)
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

// ==========================================
// 1. GET CLINIC LAB TESTS & PACKAGES CATALOG
// @route   GET /api/clinic/lab/tests-catalog?search=...&category=...
// @access  Private (Clinic or Clinic Lab)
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
// 2. POST PERFORMED LAB TESTS & PRICES INTO PATIENT APPOINTMENT DETAILS
// (Syncs 100% with GET /doctor-referrals, GET /doctor-referrals/:appointmentId & Doctor Panel)
// @route   POST /api/clinic/lab/doctor-referrals/:appointmentId/tests
// @access  Private (Clinic or Clinic Lab)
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

        const body = req.body || {};
        const rawTestsInput = parseJsonField(body.tests, []);

        if (!Array.isArray(rawTestsInput) || rawTestsInput.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Please provide at least one test in tests[] array with name and price.'
            });
        }

        const formattedIncomingTests = [];
        for (const item of rawTestsInput) {
            if (!item || typeof item !== 'object') continue;

            const hasExplicitPrice = item.price !== undefined && item.price !== null && String(item.price).trim() !== '';
            const explicitPrice = hasExplicitPrice ? Number(item.price) : null;

            if (hasExplicitPrice && (Number.isNaN(explicitPrice) || explicitPrice < 0)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid price for test '${item.name || item.testId || item.packageId || 'Unknown'}'. Price must be 0 or greater.`
                });
            }

            if (item.packageId && mongoose.Types.ObjectId.isValid(item.packageId)) {
                const pkg = await LabPackage.findById(item.packageId).select('packageName offerPrice mrp precaution').lean();
                const masterPkg = !pkg
                    ? await MasterLabPackage.findById(item.packageId).select('packageName standardMRP').lean()
                    : null;

                const resolvedName = String(item.name || pkg?.packageName || masterPkg?.packageName || '').trim();
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : Number(pkg?.offerPrice ?? pkg?.mrp ?? masterPkg?.standardMRP ?? 0);

                formattedIncomingTests.push({
                    _entryId: item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null,
                    testId: null,
                    packageId: pkg ? pkg._id : null,
                    itemType: 'LabPackage',
                    name: resolvedName,
                    price: resolvedPrice,
                    instructions: String(item.instructions ?? pkg?.precaution ?? '').trim()
                });
            } else if (item.testId && mongoose.Types.ObjectId.isValid(item.testId)) {
                const testDoc = await LabTest.findById(item.testId).select('testName discountPrice amount precaution').lean();
                const masterTest = !testDoc
                    ? await MasterLabTest.findById(item.testId).select('testName standardMRP pretestPreparation').lean()
                    : null;

                const resolvedName = String(item.name || testDoc?.testName || masterTest?.testName || '').trim();
                if (!resolvedName) continue;

                const resolvedPrice = explicitPrice !== null
                    ? explicitPrice
                    : Number(testDoc?.discountPrice ?? testDoc?.amount ?? masterTest?.standardMRP ?? 0);

                formattedIncomingTests.push({
                    _entryId: item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null,
                    testId: testDoc ? testDoc._id : null,
                    packageId: null,
                    itemType: 'LabTest',
                    name: resolvedName,
                    price: resolvedPrice,
                    instructions: String(item.instructions ?? testDoc?.precaution ?? masterTest?.pretestPreparation ?? '').trim()
                });
            } else {
                const resolvedName = String(item.name || item.testName || '').trim();
                if (!resolvedName) continue;

                const cleanItemType = ['LabTest', 'LabPackage', 'Manual'].includes(item.itemType)
                    ? item.itemType
                    : 'Manual';

                formattedIncomingTests.push({
                    _entryId: item._id && mongoose.Types.ObjectId.isValid(item._id) ? String(item._id) : null,
                    testId: null,
                    packageId: null,
                    itemType: cleanItemType,
                    name: resolvedName,
                    price: explicitPrice !== null ? explicitPrice : 0,
                    instructions: String(item.instructions || '').trim()
                });
            }
        }

        if (formattedIncomingTests.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'No valid test entries found. Provide test name (or testId/packageId) and price.'
            });
        }

        const currentReferral = appointment.clinicLabReferral || {};
        const shouldReplace = body.replace === true || body.replace === 'true';

        let finalTests = [];
        if (shouldReplace) {
            finalTests = formattedIncomingTests.map(({ _entryId, ...rest }) => rest);
        } else {
            // Upsert: updates existing test price/instructions if matched, appends new ones
            finalTests = Array.isArray(currentReferral.tests)
                ? currentReferral.tests.map((t) => (typeof t.toObject === 'function' ? t.toObject() : { ...t }))
                : [];

            for (const inc of formattedIncomingTests) {
                const { _entryId, ...cleanInc } = inc;
                const matchIndex = finalTests.findIndex((existing) => {
                    if (_entryId && existing._id && String(existing._id) === _entryId) return true;
                    if (cleanInc.testId && existing.testId && String(existing.testId) === String(cleanInc.testId)) return true;
                    if (cleanInc.packageId && existing.packageId && String(existing.packageId) === String(cleanInc.packageId)) return true;
                    return existing.name && cleanInc.name && existing.name.trim().toLowerCase() === cleanInc.name.trim().toLowerCase();
                });

                if (matchIndex !== -1) {
                    finalTests[matchIndex] = {
                        ...finalTests[matchIndex],
                        testId: cleanInc.testId || finalTests[matchIndex].testId || null,
                        packageId: cleanInc.packageId || finalTests[matchIndex].packageId || null,
                        itemType: cleanInc.itemType || finalTests[matchIndex].itemType,
                        name: cleanInc.name,
                        price: cleanInc.price,
                        instructions: cleanInc.instructions || finalTests[matchIndex].instructions || ''
                    };
                } else {
                    finalTests.push(cleanInc);
                }
            }
        }

        const allowedPriorities = ['Routine', 'Urgent', 'Emergency'];
        const cleanPriority = body.priority && allowedPriorities.includes(body.priority)
            ? body.priority
            : (currentReferral.priority && allowedPriorities.includes(currentReferral.priority) ? currentReferral.priority : 'Routine');

        const allowedLabStatuses = ['Sent', 'Sample-Collected', 'Report-Ready'];
        let cleanStatus = currentReferral.status;
        if (body.status && allowedLabStatuses.includes(body.status)) {
            cleanStatus = body.status;
        } else if (!cleanStatus || ['None', 'Cancelled'].includes(cleanStatus)) {
            cleanStatus = 'Sample-Collected';
        }

        const mergedNotes = body.notes !== undefined
            ? String(body.notes).trim()
            : (currentReferral.notes || '');

        const now = new Date();

        appointment.clinicLabReferral = {
            labId,
            tests: finalTests,
            notes: mergedNotes,
            priority: cleanPriority,
            status: cleanStatus,
            sentAt: currentReferral.sentAt || now,
            sentBy: currentReferral.sentBy || appointment.doctorId || null
        };

        // Sync clinicalSummary.investigation & optional uploadedReports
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

        const totalLabAmount = computeLabTotalAmount(appointment.clinicLabReferral.tests);
        const labDisplayName = clinicLab?.name || 'Clinic Lab';

        Promise.allSettled([
            appointment.userId
                ? sendPushNotification(
                    appointment.userId,
                    'user',
                    'Lab Tests Updated',
                    `${labDisplayName} updated ${appointment.clinicLabReferral.tests.length} test(s) (Total: ₹${totalLabAmount}) on #${appointment.bookingId}.`,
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
                    `${labDisplayName} recorded ${appointment.clinicLabReferral.tests.length} lab test(s) for #${appointment.bookingId}.`,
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
            message: `Lab tests & prices saved successfully for #${appointment.bookingId}.`,
            labBillingSummary: {
                totalTestsCount: appointment.clinicLabReferral.tests.length,
                totalLabAmount,
                status: appointment.clinicLabReferral.status,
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
// 3. UPDATE LAB STATUS & UPLOAD REPORTS
// @route   PATCH /api/clinic/lab/doctor-referrals/:appointmentId/status
// @access  Private (Clinic or Clinic Lab)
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
        const allowedStatuses = ['Sent', 'Sample-Collected', 'Report-Ready', 'Cancelled'];

        if (status && !allowedStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Invalid lab status. Allowed values: ${allowedStatuses.join(', ')}`
            });
        }

        if (!appointment.clinicLabReferral) {
            appointment.clinicLabReferral = { tests: [] };
        }
        appointment.clinicLabReferral.labId = labId;
        if (status) appointment.clinicLabReferral.status = status;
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

// ==========================================
// 4. REMOVE A SINGLE LAB TEST ENTRY & RE-SYNC
// @route   DELETE /api/clinic/lab/doctor-referrals/:appointmentId/tests/:testEntryId
// @access  Private (Clinic or Clinic Lab)
// ==========================================
const removeClinicLabAppointmentTest = async (req, res) => {
    try {
        const { clinicId, labId } = await resolveLabContext(req.user);
        if (!clinicId || !labId) {
            return res.status(403).json({
                success: false,
                message: 'Access Denied: Only an active Clinic Lab can modify lab tests.'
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

        const appointment = await Appointment.findOne({ $and: [idQuery, { clinicId }] });
        if (!appointment) {
            return res.status(404).json({
                success: false,
                message: 'Appointment not found in your clinic.'
            });
        }

        const existingTests = appointment.clinicLabReferral?.tests || [];
        const filteredTests = existingTests.filter(
            (t) =>
                String(t._id) !== targetTestId &&
                String(t.testId) !== targetTestId &&
                String(t.packageId) !== targetTestId
        );

        if (filteredTests.length === existingTests.length) {
            return res.status(404).json({
                success: false,
                message: 'Lab test entry not found on this appointment.'
            });
        }

        appointment.clinicLabReferral.tests = filteredTests;
        if (filteredTests.length === 0) {
            appointment.clinicLabReferral.status = 'None';
        }
        if (!appointment.clinicalSummary) appointment.clinicalSummary = {};
        appointment.clinicalSummary.investigation = filteredTests.map((t) => t.name).join(', ');

        await appointment.save();

        return res.status(200).json({
            success: true,
            message: 'Lab test removed and appointment synced.',
            labBillingSummary: {
                totalTestsCount: filteredTests.length,
                totalLabAmount: computeLabTotalAmount(filteredTests),
                status: appointment.clinicLabReferral.status
            },
            data: appointment.clinicLabReferral
        });
    } catch (error) {
        console.error('Remove Clinic Lab Appointment Test Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    getClinicLabTestsCatalog,
    addOrUpdateClinicLabTests,
    updateClinicLabStatusAndReports,
    removeClinicLabAppointmentTest
};