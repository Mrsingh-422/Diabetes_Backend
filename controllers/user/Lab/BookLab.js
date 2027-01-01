// controlers/user/Lab/BookLab.js
const Lab = require('../../../models/Lab');
const LabTest = require('../../../models/LabTest');
const LabPackage = require('../../../models/LabPackage');
const LabBooking = require('../../../models/LabBooking');
const Prescription = require('../../../models/Prescription');
const DeliveryCharge = require('../../../models/DeliveryCharge');
const Availability = require('../../../models/Availability');
const Coupon = require('../../../models/Coupon');
const MasterLabTest = require('../../../models/MasterLabTest');
const MasterLabPackage = require('../../../models/MasterLabPackage');
const MasterRequest = require('../../../models/MasterRequest');
const VendorKMLimit = require('../../../models/VendorKMLimit');
const Review = require('../../../models/Review'); // 👈 Import the polymorphic Review model
const UserSubscription = require('../../../models/UserSubscription'); // user subscription

const Cart = require('../../../models/Cart'); // Import check karein
const User = require('../../../models/User');
const moment = require('moment');
const { generateTimeSlots } = require('../../../utils/timeSlotHelper');
const { getDistance,calculateHaversine } = require('../../../utils/helpers');
const crypto = require('crypto');
const mongoose = require('mongoose');
const countries = require('../../../data/countries.json');
const states = require('../../../data/states.json');
const cities = require('../../../data/cities.json');
const Fuse = require('fuse.js');
const LabCategory = require('../../../models/LabCategory');
const LabPrescriptionRequest = require('../../../models/LabPrescriptionRequest'); // Import new model
const { GoogleGenerativeAI } = require("@google/generative-ai");
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const fs = require('fs');
const path = require('path');
const { deleteFile } = require('../../../utils/fileHandler')
const { processCancellationRefund } = require('../../../utils/policyHelper');


// for rating and reviews
const Doctor = require('../../../models/Doctor'); 
const Pharmacy = require('../../../models/Pharmacy');
const Ambulance = require('../../../models/Ambulance');
const Driver = require('../../../models/Driver');
// end rating
const { sendPushNotification,notifyAdminsAndVendor } = require('../../../utils/notification'); // For Notifications

const { createRazorpayOrder, verifyRazorpaySignature, fetchAndMapRazorpayPayment } = require('../../../utils/razorpay'); // 👈 Razorpay Helpers Imported
const { checkAndApplyBenefit, deductBenefitCount,checkAndApplyServiceDiscount, refundBenefitCount } = require('../../../utils/subscriptionBenefitHelper');
const { isCodEnabled } = require('../../../utils/policyHelper');





// --- UPDATED: CALCULATE BILL (Per Patient Rapid Charge Logic) ---
const calculateBillHelper = async (labId, items, patientsCount, collectionType, couponCode, isRapid, userId, appointmentTime) => {
    let itemTotal = 0;
    
    // Items total calculation (Preserving existing logic)
    const tests = items.items ? items.items.filter(i => i.productType === 'LabTest') : (items.tests || []);
    const packages = items.items ? items.items.filter(i => i.productType === 'LabPackage') : (items.packages || []);

    for (let t of tests) {
        const id = t.itemId || t.testId;
        const test = await LabTest.findById(id);
        if (test) itemTotal += (test.discountPrice || test.amount);
    }
    for (let p of packages) {
        const id = p.itemId || p.packageId;
        const pkg = await LabPackage.findById(id);
        if (pkg) itemTotal += (pkg.offerPrice || pkg.mrp);
    }

    itemTotal = itemTotal * patientsCount; 

    let homeVisitCharge = 0;
    const charges = await DeliveryCharge.findOne({ vendorId: labId });

    if (collectionType === 'Home Collection') {
        let standardFee = charges ? Number(charges.fixedPrice) : 40;
        
        // 🚨 SUBSCRIPTION CHECK: Free Lab Delivery Check
        const labDeliveryBenefit = await checkAndApplyBenefit(userId, 'freeLabDeliveriesCount', standardFee);
        
        if (labDeliveryBenefit.isApplied) {
            homeVisitCharge = 0; // Set to 0 if plan benefit is active
        } else if (charges && charges.freeDeliveryThreshold && itemTotal >= charges.freeDeliveryThreshold) {
            homeVisitCharge = 0;
        } else {
            homeVisitCharge = standardFee;
        }
    }
    
    let rapidCharge = 0;
    if (isRapid) {
        rapidCharge = charges ? Number(charges.fastDeliveryExtra) : 100;
    }

    let slotCharge = 0;
    if (appointmentTime && appointmentTime !== 'Immediate') {
        const availConfig = await Availability.findOne({ vendorId: labId });
        if (availConfig && availConfig.premiumSlots) {
            const premiumSlotMatch = availConfig.premiumSlots.find(ps => ps.time.trim() === appointmentTime.trim());
            if (premiumSlotMatch) slotCharge = Number(premiumSlotMatch.extraFee) || 0;
        }
    }

    let couponDiscount = 0;
    let couponId = null;
    if (couponCode) {
        const coupon = await Coupon.findOne({ couponName: couponCode.toUpperCase(), isActive: true });
        if (coupon && itemTotal >= coupon.minOrderAmount) {
            couponDiscount = Math.min((itemTotal * coupon.discountPercentage) / 100, coupon.maxDiscount);
            couponId = coupon._id;
        }
    }

    const totalAmount = (itemTotal - couponDiscount) + homeVisitCharge + rapidCharge + slotCharge;

    return { 
        itemTotal, 
        couponDiscount, 
        couponId,
        homeVisitCharge, 
        rapidDeliveryCharge: rapidCharge, 
        slotCharge, 
        totalAmount: Math.round(totalAmount)
    };
};


// --- HELPER: Pricing Logic (Production Level) ---
// --- UPDATED HELPER: Pricing Logic with Slot Charges ---
// --- UPDATED HELPER: Bill Calculation with Slot Premium ---
const calculateBill = async (labId, items, patientsCount, collectionType, couponCode, isRapid, userId, appointmentTime) => {
    let itemTotal = 0;

    // Cart se aa raha hai toh items.items hoga, Direct booking hai toh items.tests/packages hoga
    const tests = items.items ? items.items.filter(i => i.productType === 'LabTest') : (items.tests || []);
    const packages = items.items ? items.items.filter(i => i.productType === 'LabPackage') : (items.packages || []);

    // 1. Calculate Tests Total
    for (let t of tests) {
        // Cart mein 'itemId' hota hai, Direct booking mein 'testId'
        const id = t.itemId || t.testId;
        const test = await LabTest.findById(id);
        if (test) itemTotal += test.discountPrice || test.amount;
    }

    // 2. Calculate Packages Total
    for (let p of packages) {
        const id = p.itemId || p.packageId;
        const pkg = await LabPackage.findById(id);
        if (pkg) itemTotal += pkg.offerPrice || pkg.mrp;
    }

    // Multiply items by patient count
    itemTotal = itemTotal * patientsCount;

    // ... baaki logic (Delivery, Slot Charge, Coupon) same rahega ...
    let homeVisitCharge = 0;
    let rapidCharge = 0;
    const charges = await DeliveryCharge.findOne({ vendorId: labId });
    if (collectionType === 'Home Collection' && charges) homeVisitCharge = charges.fixedPrice || 0;
    if (isRapid && charges) rapidCharge = (charges.fastDeliveryExtra || 0) * patientsCount;

    let slotCharge = 0;
    const availConfig = await Availability.findOne({ vendorId: labId });
    if (availConfig && appointmentTime) {
        const premium = availConfig.premiumSlots.find(ps => ps.time === appointmentTime);
        if (premium) slotCharge = premium.extraFee || 0;
    }

    let couponDiscount = 0;
    let couponId = null;
    if (couponCode) {
        const coupon = await Coupon.findOne({ couponName: couponCode.toUpperCase(), isActive: true });
        if (coupon && itemTotal >= coupon.minOrderAmount) {
            couponDiscount = Math.min((itemTotal * coupon.discountPercentage) / 100, coupon.maxDiscount);
            couponId = coupon._id;
        }
    }

    const totalAmount = (itemTotal - couponDiscount) + homeVisitCharge + rapidCharge + slotCharge;
    return { itemTotal, couponDiscount, couponId, homeVisitCharge, rapidDeliveryCharge: rapidCharge, slotCharge, totalAmount };
};
// --- NEW HELPER: Multi-Patient, Multi-Address Bill Calculation ---
const calculateStructuredBill = async (labId, patientMappings, collectionType, couponCode, isRapid, userId, appointmentTime) => {
    let itemTotal = 0;
    const totalPatients = patientMappings.length;

    // 1. Calculate sum of assigned items for each patient
    for (let mapping of patientMappings) {
        for (let item of mapping.items) {
            if (item.productType === 'LabTest') {
                const test = await LabTest.findById(item.itemId);
                if (test) itemTotal += (test.discountPrice || test.amount);
            } else if (item.productType === 'LabPackage') {
                const pkg = await LabPackage.findById(item.itemId);
                if (pkg) itemTotal += (pkg.offerPrice || pkg.mrp);
            }
        }
    }

    // 2. Calculate Home Visit Charge
    let homeVisitCharge = 0;
    const charges = await DeliveryCharge.findOne({ vendorId: labId });

    if (collectionType === 'Home Collection') {
        let standardFee = charges ? Number(charges.fixedPrice) : 40;
        
        // Subscription check for free home visits
        const labDeliveryBenefit = await checkAndApplyBenefit(userId, 'freeLabDeliveriesCount', standardFee);
        
        if (labDeliveryBenefit.isApplied) {
            homeVisitCharge = 0;
        } else if (charges && charges.freeDeliveryThreshold && itemTotal >= charges.freeDeliveryThreshold) {
            homeVisitCharge = 0;
        } else {
            homeVisitCharge = standardFee;
        }
    }
    
    // 3. Calculate Rapid Delivery Surcharge (Calculated per assigned patient)
    let rapidCharge = 0;
    if (isRapid) {
        const baseRapidCharge = charges ? Number(charges.fastDeliveryExtra) : 100;
        rapidCharge = baseRapidCharge * totalPatients;
    }

    // 4. Calculate Premium Slot Charge
    let slotCharge = 0;
    if (appointmentTime && appointmentTime !== 'Immediate') {
        const availConfig = await Availability.findOne({ vendorId: labId });
        if (availConfig && availConfig.premiumSlots) {
            const premiumSlotMatch = availConfig.premiumSlots.find(ps => ps.time.trim() === appointmentTime.trim());
            if (premiumSlotMatch) slotCharge = Number(premiumSlotMatch.extraFee) || 0;
        }
    }

    // 5. Calculate Coupon Discounts
    let couponDiscount = 0;
    let couponId = null;
    if (couponCode) {
        const coupon = await Coupon.findOne({ couponName: couponCode.toUpperCase(), isActive: true });
        if (coupon && itemTotal >= coupon.minOrderAmount) {
            couponDiscount = Math.min((itemTotal * coupon.discountPercentage) / 100, coupon.maxDiscount);
            couponId = coupon._id;
        }
    }

    const totalAmount = (itemTotal - couponDiscount) + homeVisitCharge + rapidCharge + slotCharge;

    return { 
        itemTotal, 
        couponDiscount, 
        couponId,
        homeVisitCharge, 
        rapidDeliveryCharge: rapidCharge, 
        slotCharge, 
        totalAmount: Math.round(totalAmount)
    };
};



 // 1. NEW: Get Delivery Charges for Lab in User Cart
const getLabDeliveryCharges = async (req, res) => {
    try {
        const cart = await Cart.findOne({ userId: req.user.id });
        if (!cart || !cart.labCart.labId) {
            return res.status(400).json({ success: false, message: "No lab selected in cart" });
        }

        const labId = cart.labCart.labId;

        // Vendor specific charges fetch karein
        let charges = await DeliveryCharge.findOne({ vendorId: labId });

        // Agar vendor ne set nahi kiya, toh standard defaults return karein
        if (!charges) {
            return res.json({ 
                success: true, 
                isDefault: true,
                data: { fixedPrice: 50, fixedDistance: 5, pricePerKM: 10, fastDeliveryExtra: 100 } 
            });
        }
        
        res.json({ success: true, data: charges, isDefault: false });
    } catch (error) { res.status(500).json({ message: error.message }); }
};





// @desc    Get Standard Catalog Tests (Prioritizes tests listed by vendors first)
// @route   GET /user/labs/standard-tests
// @access  Public
const getStandardCatalogTests = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const { search, mainCategory, labId, vendorId } = req.query;

        let matchQuery = { isActive: true };
        if (mainCategory) matchQuery.mainCategory = mainCategory;
        
        // Instant search when query length >= 1
        if (search && search.trim().length >= 1) {
            matchQuery.testName = new RegExp(search.trim(), 'i');
        }

        const targetVendorId = labId || vendorId;
        const isValidVendorObjectId = targetVendorId && mongoose.isValidObjectId(targetVendorId);

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },
            {
                $lookup: {
                    from: "labtests", // DB collection name
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    // Calculate lowest available price, fallback to standardMRP if no vendor listed
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: { $min: "$vendorList.discountPrice" },
                            else: "$standardMRP"
                        }
                    },
                    // 🌟 Flag 1: Checks if ANY vendor has this test in their inventory (1 = Yes, 0 = No)
                    hasVendor: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: 1,
                            else: 0
                        }
                    },
                    // 🌟 Flag 2: Checks if a SPECIFIC vendor has added it (if labId / vendorId passed in query)
                    isSpecificVendorTest: isValidVendorObjectId ? {
                        $cond: {
                            if: {
                                $in: [
                                    new mongoose.Types.ObjectId(targetVendorId),
                                    "$vendorList.labId"
                                ]
                            },
                            then: 1,
                            else: 0
                        }
                    } : { $literal: 0 },

                    categoryWeight: {
                        $switch: {
                            branches: [
                                { case: { $eq: ["$mainCategory", "Pathology"] }, then: 1 },
                                { case: { $eq: ["$mainCategory", "Radiology"] }, then: 2 },
                                { case: { $eq: ["$mainCategory", "Microbiology"] }, then: 3 }
                            ],
                            default: 4
                        }
                    }
                }
            },
            // 🌟 SORTING ENGINE:
            // 1. Specific Vendor's tests first (if labId/vendorId passed in query)
            // 2. Tests present in ANY vendor's inventory come before tests with 0 vendors
            // 3. Most popular tests (highest vendor count)
            // 4. Category priority & alphabetical order
            {
                $sort: {
                    isSpecificVendorTest: -1,
                    hasVendor: -1,
                    vendorCount: -1,
                    categoryWeight: 1,
                    testName: 1
                }
            },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.status(200).json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) { 
        console.error("getStandardCatalogTests Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};
// 1. SEARCH STANDARD TESTS (POST - Master Catalog)
const searchStandardTests = async (req, res) => {
    try {
        const { query, mainCategory } = req.body; // Search string aur Category body se
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        let matchQuery = { isActive: true };
        if (mainCategory) matchQuery.mainCategory = mainCategory;
        if (query) matchQuery.testName = new RegExp(query, 'i');

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },
            {
                $lookup: {
                    from: "labtests", // Lab specific prices check karne ke liye
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.discountPrice" }
                }
            },
            { $sort: { vendorCount: -1, testName: 1 } }, // Popularity (vendor count) ke hisab se sort
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.json({
            success: true,
            total,
            page,
            pages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// --- NEW: GET STANDARD CATALOG PACKAGES (For User Discovery) --- // pagination 20
// GET /user/labs/standard-packages?category=Full Body Checkup


const getStandardPackages = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;
        const { search, category, mainCategory, gender } = req.query;

        let matchQuery = { isActive: true };
        if (search && search.trim() !== "") matchQuery.packageName = new RegExp(search.trim(), 'i');
        if (category && category.trim() !== "") matchQuery.category = category.trim();
        if (mainCategory && mainCategory.trim() !== "") matchQuery.mainCategory = mainCategory.trim();
        if (gender && gender.trim() !== "") matchQuery.gender = { $in: [gender.trim(), 'Both'] };

        const aggregate = MasterLabPackage.aggregate([
            { $match: matchQuery },
            
            // 1. Lookup active lab vendor offerings for price & count calculation
            {
                $lookup: {
                    from: "labpackages",
                    localField: "_id",
                    foreignField: "masterPackageId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },

            // 2. Lookup tests from masterlabtests to extract only test names
            {
                $lookup: {
                    from: "masterlabtests",
                    localField: "tests",
                    foreignField: "_id",
                    as: "testsData",
                    pipeline: [
                        { $project: { _id: 0, testName: 1 } }
                    ]
                }
            },
            
            // 3. Compute counts & extract test names array
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.offerPrice" },
                    testCount: { $size: "$tests" },
                    testNames: "$testsData.testName" // 👈 Array of test name strings
                }
            },
            
            // 4. Strict projection (Only requested lightweight fields)
            { 
                $project: { 
                    _id: 1,
                    packageName: 1,
                    mainCategory: 1,
                    category: 1,
                    sampleTypes: 1,
                    vendorCount: 1,
                    minPrice: 1,
                    testCount: 1,
                    testNames: 1,
                    standardMRP: 1,
                    gender: 1
                } 
            },
            
            { $sort: { vendorCount: -1, packageName: 1 } },
            
            // 5. 20-item pagination facet
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        res.status(200).json({
            success: true,
            total: result[0].metadata[0]?.total || 0,
            currentPage: page,
            totalPages: Math.ceil((result[0].metadata[0]?.total || 0) / limit),
            data: result[0].data
        });
    } catch (error) { 
        console.error("getStandardPackages Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// 2. SEARCH STANDARD PACKAGES (POST - Master Catalog)
const searchStandardPackages = async (req, res) => {
    try {
        const { query, category } = req.body;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        let matchQuery = { isActive: true };
        if (query) matchQuery.packageName = new RegExp(query, 'i');
        if (category) matchQuery.category = category;

        const aggregate = MasterLabPackage.aggregate([
            { $match: matchQuery },
            {
                $lookup: {
                    from: "labpackages",
                    localField: "_id",
                    foreignField: "masterPackageId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.offerPrice" }
                }
            },
            { $sort: { vendorCount: -1, packageName: 1 } },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.json({
            success: true,
            total,
            page,
            pages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) { res.status(500).json({ message: error.message }); }
};
// GET STANDARD PACKAGES FOR FEMALE
// Endpoint: GET /user/labs/standard-packages/female?page=1&mainCategory=Pathology
const getFemaleStandardPackages = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;
        const { search, mainCategory } = req.query; // 👈 Extracted mainCategory from query

        // FILTER LOGIC: Gender should be 'Female'
        let matchQuery = { 
            isActive: true, 
            gender: { $in: ['Female'] } 
        };

        if (search) matchQuery.packageName = new RegExp(search, 'i');
        if (mainCategory) matchQuery.mainCategory = mainCategory; // 👈 Added mainCategory Filter [2]

        const aggregate = MasterLabPackage.aggregate([
            { $match: matchQuery },
            {
                $lookup: {
                    from: "labpackages", // Check availability in labs
                    localField: "_id",
                    foreignField: "masterPackageId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.offerPrice" }
                }
            },
            { $sort: { gender: 1, vendorCount: -1 } }, 
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

//  Endpoint: GET /user/labs/standard-tests/female?page=1&mainCategory=Pathology
const getFemaleStandardTests = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;
        const { search, mainCategory } = req.query; // 👈 Extracted mainCategory and optional search [2]

        // FILTER: Female tests
        let matchQuery = { 
            isActive: true, 
            gender: { $in: ['Female'] } 
        };

        if (search) matchQuery.testName = new RegExp(search, 'i'); // Optional search support
        if (mainCategory) matchQuery.mainCategory = mainCategory; // 👈 Added mainCategory Filter [2]

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },
            {
                $lookup: {
                    from: "labtests",
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.discountPrice" }
                }
            },
            { $sort: { testName: 1 } },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0; // Total calculation aligned with standard pagination [2]

        res.json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};




// Default Location: Delhi (Coordinates)
const DEFAULT_LAT = 28.6139;
const DEFAULT_LNG = 77.2090;

// endpoint: GET /user/labs/suggestions?query=Del
const getSearchSuggestions = (req, res) => {
    try {
        const { query } = req.query;
        if (!query || query.length < 2) return res.json({ success: true, data: [] });

        const search = query.toLowerCase();

        // 1. Search in Cities (City, State, Country)
        const matchedCities = cities
            .filter(c => c.name.toLowerCase().includes(search))
            .slice(0, 10); // Performance: Sirf 10 results

        const suggestions = matchedCities.map(city => {
            const state = states.find(s => s.id == city.state_id);
            const country = countries.find(c => c.id == state?.country_id);
            
            return {
                city: city.name,
                state: state?.name || "",
                country: country?.name || "",
                display: `${city.name}, ${state?.name || ''}, ${country?.name || ''}`
            };
        });

        res.json({ success: true, data: suggestions });
    } catch (error) {
        res.status(500).json({ message: "Error fetching suggestions" });
    }
};
// endpoint: GET /user/labs/lab-suggestions?query=Mud
// searchbar ke liye in Labs
const getLabSuggestions = async (req, res) => {
    try {
        const { query } = req.query;
        if (!query || query.length < 2) return res.json({ success: true, data: [] });

        const searchRegex = new RegExp(query, 'i');

        // Database mein Lab names dhoondein
        const labs = await Lab.find({
            name: searchRegex,
            profileStatus: 'Approved',
            isActive: true
        })
        .select('name city profileImage') // Sirf zaroori data uthayein
        .limit(10)
        .lean();

        const suggestions = labs.map(lab => ({
            id: lab._id,
            name: lab.name,
            city: lab.city,
            image: lab.profileImage,
            display: lab.name // Frontend display ke liye
        }));

        res.json({ success: true, data: suggestions });
    } catch (error) {
        res.status(500).json({ message: "Error fetching lab suggestions" });
    }
};


// POST /user/labs/list
const getLabs = async (req, res) => {
try {
let { lat, lng, search, city, state, country } = req.body;
const filterLat = lat || DEFAULT_LAT;
    const filterLng = lng || DEFAULT_LNG;

    // Strictly filters: Only APPROVED and ACTIVE labs (isActive must be true, offline ones included)
    let query = { profileStatus: 'Approved', isActive: true };

    if (city) query.city = new RegExp(`^${city}$`, 'i');
    if (state) query.state = new RegExp(`^${state}$`, 'i');
    if (country) query.country = new RegExp(`^${country}$`, 'i');

    if (search) {
        const searchRegex = new RegExp(search, 'i');
        if (city) {
            query.name = searchRegex;
        } else {
            query.$or = [
                { name: searchRegex },
                { city: searchRegex },
                { state: searchRegex }
            ];
        }
    }

    // Projecting 'isOnline' along with other fields
    const labs = await Lab.find(query).select('name profileImage city state country address rating totalReviews isHomeCollectionAvailable isRapidServiceAvailable location is24x7 isInsuranceAccepted acceptedInsurances labImages isOnline').lean();

    let finalLabs = [];
    const limitConfig = await VendorKMLimit.findOne({ vendorType: 'Lab', isActive: true });
    const maxRadius = limitConfig ? limitConfig.kmLimit : 100;

    for (let lab of labs) {
        let distance = null;

        if (lab.location?.lat) {
            distance = await getDistance(filterLat, filterLng, lab.location.lat, lab.location.lng);
        }
        
        const isBroadSearch = !!(city || search);

        if (isBroadSearch || distance <= maxRadius) {
            const [minTest, minPackage] = await Promise.all([
                LabTest.findOne({ labId: lab._id, isActive: true }).sort({ discountPrice: 1 }).select('discountPrice'),
                LabPackage.findOne({ labId: lab._id, isActive: true }).sort({ offerPrice: 1 }).select('offerPrice')
            ]);

            const startingPrice = Math.min(minTest?.discountPrice || Infinity, minPackage?.offerPrice || Infinity);

            finalLabs.push({
                ...lab,
                distance: distance ? distance.toFixed(1) : "N/A",
                startingPrice: startingPrice === Infinity ? 0 : startingPrice
            });
        }
    }

    finalLabs.sort((a, b) => {
        if (a.distance === "N/A") return 1;
        if (b.distance === "N/A") return -1;
        return parseFloat(a.distance) - parseFloat(b.distance);
    });

    res.json({ 
        success: true, 
        count: finalLabs.length, 
        locationApplied: (!lat || !lng) ? "Delhi (Default Base)" : "User GPS Base",
        isGlobalSearch: !!(city || search),
        data: finalLabs 
    });

} catch (error) { 
    res.status(500).json({ message: error.message }); 
}
};
// 1. GET LAB PROFILE (Sirf Lab ki basic info)
const getLabDetails = async (req, res) => {
try {
const { id } = req.params;
const lab = await Lab.findById(id)
        .select('name country state city address profileImage rating totalReviews isHomeCollectionAvailable isRapidServiceAvailable isInsuranceAccepted acceptedInsurances about location documents.labImages is24x7 isActive isOnline')
        .lean();
    
    // 🚨 CRITICAL CHECK: Block access if lab is inactive by Admin
    if (!lab || lab.isActive === false) {
        return res.status(404).json({ success: false, message: "Lab profile is inactive or not found." });
    }

    const config = await Availability.findOne({ vendorId: id });
    
    let openStatus = "Closed";
    let timingLabel = "Timings not set";
    let nextSlot = null;

    if (config) {
        const now = moment();
        timingLabel = `Open ${config.startTime} - ${config.endTime}`;

        const isOffDay = config.offDays.includes(now.format('dddd'));
        const startTime = moment(config.startTime, "HH:mm");
        const endTime = moment(config.endTime, "HH:mm");
        
        if (!isOffDay && now.isBetween(startTime, endTime)) {
            openStatus = "Open Now";
        }

        const allSlots = generateTimeSlots(config);
        
        const bookedCounts = await LabBooking.aggregate([
            { $match: { labId: lab._id, appointmentDate: new Date(now.startOf('day')), status: { $ne: 'Cancelled' } } },
            { $group: { _id: "$appointmentTime", count: { $sum: 1 } } }
        ]);

        for (let slot of allSlots) {
            const slotTime = moment(slot.time, "hh:mm A");
            if (slotTime.isAfter(now)) {
                const booking = bookedCounts.find(b => b._id === slot.time);
                const isFull = config.maxClientsPerSlot !== 0 && (booking ? booking.count : 0) >= config.maxClientsPerSlot;
                
                if (!isFull) {
                    nextSlot = {
                        date: "Today",
                        time: slot.time
                    };
                    break;
                }
            }
        }

        if (!nextSlot) {
            nextSlot = {
                date: "Tomorrow",
                time: allSlots[0]?.time || "N/A"
            };
        }
    }

    const recentReviews = await Review.find({ targetId: id, targetType: 'Lab' })
        .select('userName rating comment createdAt')
        .sort({ createdAt: -1 })
        .limit(3)
        .lean();

    res.json({ 
        success: true, 
        data: {
            ...lab,
            openStatus,           
            timingLabel,          
            gallery: lab.documents?.labImages || [], 
            nextAvailableSlot: nextSlot, 
            recentReviews,
            isOnline: lab.isOnline ?? true // Sends online status to UI
        } 
    });
} catch (error) { 
    res.status(500).json({ success: false, message: error.message }); 
}
};





// 2. GET LAB TESTS (Paginated - 20 per page)
const getLabInventoryTests = async (req, res) => {
    try {
        const { labId } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        const total = await LabTest.countDocuments({ labId, isActive: true });
        const tests = await LabTest.find({ labId, isActive: true })
            .populate('masterTestId')
            .sort({ testName: 1 })
            .skip(skip)
            .limit(limit);

        res.json({
            success: true,
            total,
            page,
            pages: Math.ceil(total / limit),
            data: tests
        });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// 3. SEARCH LAB TESTS (POST API - Paginated)
const searchLabInventoryTests = async (req, res) => {
    try {
        const { labId } = req.params;
        const { query } = req.body;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;

        const searchCriteria = {
            labId,
            isActive: true,
            testName: { $regex: query, $options: 'i' }
        };

        const total = await LabTest.countDocuments(searchCriteria);
        const tests = await LabTest.find(searchCriteria)
            .populate('masterTestId')
            .limit(limit)
            .skip((page - 1) * limit);

        res.json({ success: true, total, data: tests });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// 4. GET LAB PACKAGES (Paginated - 20 per page)
const getLabInventoryPackages = async (req, res) => {
    try {
        const { labId } = req.params;
        const page = parseInt(req.query.page) || 1;
        const limit = 20;

        const total = await LabPackage.countDocuments({ labId, isActive: true });
        
        const packages = await LabPackage.find({ labId, isActive: true })
            .populate({ path: 'tests', model: 'MasterLabTest' })
            .populate('masterPackageId') // Populates Master template dynamically [cite: getLabInventoryPackages]
            .skip((page - 1) * limit)
            .limit(limit)
            .lean();

        const resolvedPackages = packages.map(pkg => {
            const master = pkg.masterPackageId || {};
            
            // 🚨 UNIFIED ID RESOLUTION: [cite: 2.1]
            // If custom, masterPackageId is set to pkg._id (the listed package ID itself).
            // If standard, it falls back to master._id (the template ID).
            const unifiedMasterId = pkg.isCustom ? pkg._id : (master._id || pkg._id);

            return {
                ...pkg,
                shortDescription: pkg.shortDescription || master.shortDescription || "",
                longDescription: pkg.longDescription || master.longDescription || "",
                isFastingRequired: pkg.isFastingRequired !== undefined ? pkg.isFastingRequired : (master.isFastingRequired || false),
                fastingDuration: pkg.fastingDuration || master.fastingDuration || "",
                preparations: (pkg.preparations && pkg.preparations.length > 0) ? pkg.preparations : (master.preparations || []),
                detailedDescription: (pkg.detailedDescription && pkg.detailedDescription.length > 0) ? pkg.detailedDescription : (master.detailedDescription || []),
                faqs: (pkg.faqs && pkg.faqs.length > 0) ? pkg.faqs : (master.faqs || []),
                tags: (pkg.tags && pkg.tags.length > 0) ? pkg.tags : (master.tags || []),
                lifestyleTags: (pkg.lifestyleTags && pkg.lifestyleTags.length > 0) ? pkg.lifestyleTags : (master.lifestyleTags || []),
                packageImage: pkg.packageImage || master.packageImage || null,
                mainCategory: pkg.mainCategory || master.mainCategory || "Pathology",
                category: pkg.category || master.category || "",
                
                // 🚨 COMMON KEY: masterPackageId holds the unified ID for both standard and custom packages! [cite: 2.1]
                masterPackageId: unifiedMasterId
            };
        });

        res.json({ 
            success: true, 
            total, 
            page, 
            pages: Math.ceil(total / limit), 
            data: resolvedPackages 
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};


// 5. SEARCH LAB PACKAGES (POST API - Paginated)
const searchLabInventoryPackages = async (req, res) => {
    try {
        const { labId } = req.params;
        const { query } = req.body;
        
        const searchCriteria = {
            labId,
            isActive: true,
            packageName: { $regex: query, $options: 'i' }
        };

        const packages = await LabPackage.find(searchCriteria)
            .populate({ path: 'tests', model: 'MasterLabTest' })
            .limit(20);

        res.json({ success: true, count: packages.length, data: packages });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// Helper: Normalizes any time string ("09:00", "09:00 AM", "09:00 AM - 10:00 AM") to strict 24-hr "HH:mm"
const normalizeTimeSlot = (timeStr) => {
    if (!timeStr) return "";
    let clean = String(timeStr).trim();
    // If range like "09:00 AM - 10:00 AM" or "09:00 - 10:00", extract the start time
    if (clean.includes('-')) {
        clean = clean.split('-')[0].trim();
    }
    const m = moment(clean, ["HH:mm", "H:mm", "hh:mm A", "h:mm A", "hh:mma", "h:mma"]);
    return m.isValid() ? m.format("HH:mm") : clean;
};

// @desc    Get Lab Time Slots for Date (Accurately matches all 12-hr/24-hr/Range time formats against bookings & prescriptions)
// @route   GET /user/labs/slots
// @access  Public / User
const getLabSlots = async (req, res) => {
    try {
        const { labId, date } = req.query;

        if (!labId || !date) {
            return res.status(400).json({ success: false, message: "labId and date (YYYY-MM-DD) are required." });
        }

        if (!mongoose.isValidObjectId(labId)) {
            return res.status(400).json({ success: false, message: "Invalid Lab ID format." });
        }

        const config = await Availability.findOne({ vendorId: labId, vendorType: 'Lab' }).lean();
        if (!config) {
            return res.status(404).json({ success: false, message: "Slots are not configured for this Lab." });
        }

        const dayName = moment(date).format('dddd');
        if (Array.isArray(config.offDays) && config.offDays.includes(dayName)) {
            return res.status(200).json({
                success: true,
                isClosed: true,
                message: `Lab is closed on ${dayName}s.`,
                slots: []
            });
        }

        const allSlots = generateTimeSlots(config);
        const startOfDay = moment(date).startOf('day').toDate();
        const endOfDay = moment(date).endOf('day').toDate();

        // 1. Fetch Confirmed Lab Bookings
        const bookedOrders = await LabBooking.find({
            labId,
            appointmentDate: { $gte: startOfDay, $lte: endOfDay },
            status: { $nin: ['Cancelled', 'No-Show'] }
        }).select('appointmentTime').lean();

        // 2. Fetch Active Prescription Requests holding a slot
        const activePrescriptionHolds = await LabPrescriptionRequest.find({
            labId,
            appointmentDate: { $gte: startOfDay, $lte: endOfDay },
            status: { $in: ['Pending Review', 'Reviewing', 'Bill Generated', 'Pending Payment'] }
        }).select('appointmentTime').lean();

        // 3. Aggregate Usage Count using Normalized "HH:mm" Keys
        const slotOccupancyMap = {};

        bookedOrders.forEach(b => {
            if (b.appointmentTime) {
                const normalized = normalizeTimeSlot(b.appointmentTime);
                slotOccupancyMap[normalized] = (slotOccupancyMap[normalized] || 0) + 1;
            }
        });

        activePrescriptionHolds.forEach(pr => {
            if (pr.appointmentTime) {
                const normalized = normalizeTimeSlot(pr.appointmentTime);
                slotOccupancyMap[normalized] = (slotOccupancyMap[normalized] || 0) + 1;
            }
        });

        const maxCapacity = Number(config.maxClientsPerSlot || 0); // 0 means unlimited
        const isToday = moment().format('YYYY-MM-DD') === moment(date).format('YYYY-MM-DD');
        const currentTime = moment();

        const formattedSlots = allSlots.map(slot => {
            const normalizedSlotTime = normalizeTimeSlot(slot.time);
            const slotStartMoment = moment(`${date} ${normalizedSlotTime}`, 'YYYY-MM-DD HH:mm');
            const isPast = isToday && slotStartMoment.isBefore(currentTime);
            const isManuallyBlocked = Array.isArray(config.unavailableSlots) && 
                config.unavailableSlots.some(un => normalizeTimeSlot(un) === normalizedSlotTime);

            const totalBookedCount = slotOccupancyMap[normalizedSlotTime] || 0;
            const isCapacityFull = maxCapacity > 0 && totalBookedCount >= maxCapacity;

            let status = "Available";
            let isAvailable = true;

            if (isPast) {
                status = "Past";
                isAvailable = false;
            } else if (isManuallyBlocked) {
                status = "Unavailable";
                isAvailable = false;
            } else if (isCapacityFull) {
                status = "Booked";
                isAvailable = false;
            }

            return {
                ...slot,
                normalizedTime: normalizedSlotTime,
                displayTime: moment(normalizedSlotTime, "HH:mm").format("hh:mm A"),
                isAvailable,
                status,
                currentBookedCount: totalBookedCount,
                maxAllowedClients: maxCapacity > 0 ? maxCapacity : "Unlimited"
            };
        });

        res.status(200).json({
            success: true,
            isClosed: false,
            date,
            totalSlots: formattedSlots.length,
            availableSlotsCount: formattedSlots.filter(s => s.isAvailable).length,
            slots: formattedSlots
        });

    } catch (error) {
        console.error("Get Lab Slots Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET AVAILABLE COUPONS (Admin Global + Specific Vendor)
const getAvailableCoupons = async (req, res) => {
    try {
        const userId = req.user.id;

        // 1. User ki cart find karein aur Item Total calculate karein
        const cart = await Cart.findOne({ userId });
        
        if (!cart || !cart.labCart || !cart.labCart.labId || cart.labCart.items.length === 0) {
            return res.status(200).json({ success: false, message: "Cart empty or No lab selected" });
        }

        const labId = cart.labCart.labId;
        const itemTotal = cart.labCart.items.reduce((acc, i) => acc + (i.price * i.quantity), 0);
        const today = new Date();

        // 2. Base Coupons Fetch karein (Active + Not Expired + Vendor Match)
        const allCoupons = await Coupon.find({ 
            isActive: true,
            expiryDate: { $gte: today }, 
            $or: [
                { vendorId: labId },       // Specific Lab ke coupons
                { 
                    isAdminCreated: true, 
                    vendorType: { $in: ['Lab', 'All'] }, // Admin ke Global coupons (Lab ya All category)
                    vendorId: null 
                }
            ]
        }).sort({ createdAt: -1 });

        // 3. Logic Implementation: Har coupon ko current user/cart ke liye validate karein
        const validatedCoupons = allCoupons.map(coupon => {
            let isApplicable = true;
            let reason = "Coupon is available";
            let amountToCollect = 0;

            // A. Check Min Order Amount
            if (itemTotal < coupon.minOrderAmount) {
                isApplicable = false;
                amountToCollect = coupon.minOrderAmount - itemTotal;
                reason = `Add ₹${amountToCollect} more to apply this coupon.`;
            }

            // B. Check Max Usage for this specific User
            // Note: usedBy array se user ki ID aur usageCount match karein
            const userUsage = coupon.usedBy.find(u => u.userId.toString() === userId.toString());
            if (userUsage && userUsage.usageCount >= coupon.maxUsagePerUser) {
                isApplicable = false;
                reason = "You have reached the maximum usage limit for this coupon.";
            }

            // C. Return coupon details with status flags (Frontend help ke liye)
            return {
                ...coupon._doc, // Mongoose document se data extract karein
                isApplicable,
                validationMessage: reason,
                amountShort: amountToCollect,
                potentialDiscount: Math.min((itemTotal * coupon.discountPercentage) / 100, coupon.maxDiscount)
            };
        });

        res.json({ 
            success: true, 
            count: validatedCoupons.length, 
            cartTotal: itemTotal,
            data: validatedCoupons 
        });

    } catch (error) { 
        console.error("Coupon Validation Error:", error);
        res.status(500).json({ message: error.message }); 
    }
};
const validateLabCoupon = async (req, res) => {
    try {
        const { couponName, labId, totalAmount } = req.body;
        const coupon = await Coupon.findOne({ 
            couponName: couponName.toUpperCase(), 
            $or: [{ vendorId: labId }, { vendorType: 'Lab' }, { vendorType: 'All' }],
            isActive: true,
            expiryDate: { $gte: new Date() }
        });

        if (!coupon) return res.status(404).json({ message: "Invalid or expired coupon" });
        if (totalAmount < coupon.minOrderAmount) return res.status(400).json({ message: `Min order ₹${coupon.minOrderAmount} required` });

        const discount = Math.min((totalAmount * coupon.discountPercentage) / 100, coupon.maxDiscount);
        res.json({ success: true, discount });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


// @desc    Evaluate Lab Checkout Bill Summary (Screenshot & Logistics Config Synced)
// @route   POST /user/labs/checkout
// @access  Private (User)
const checkoutLabBooking = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "User not authenticated." });
        }

        const {
            labId,
            collectionType = 'Home Collection',
            isRapid = false,
            couponCode,
            userLat,
            userLng
        } = req.body;

        if (!labId) {
            return res.status(400).json({ success: false, message: "labId is required." });
        }

        const cart = await Cart.findOne({ userId });
        if (!cart || !cart.labCart || !cart.labCart.items || cart.labCart.items.length === 0) {
            return res.status(400).json({
                success: false,
                errorStep: "CART_EMPTY",
                message: "Your lab cart is empty. Please add tests or packages before checkout."
            });
        }

        let rawPatients = req.body.selectedPatients || req.body.patients || req.body.selectedPatientIds || cart.labCart.selectedPatients || [];
        if (typeof rawPatients === 'string') {
            try { rawPatients = JSON.parse(rawPatients); } catch (e) { rawPatients = []; }
        }

        const patientMultiplier = Array.isArray(rawPatients) && rawPatients.length > 0 ? rawPatients.length : 1;

        let parsedAddress = null;
        if (req.body.address) {
            try {
                parsedAddress = typeof req.body.address === 'string' ? JSON.parse(req.body.address) : req.body.address;
            } catch (e) {
                parsedAddress = null;
            }
        }

        let baseTestsTotal = 0;
        const processedItems = [];

        for (const item of cart.labCart.items) {
            const unitPrice = Number(item.price || 0);
            baseTestsTotal += unitPrice;

            processedItems.push({
                productType: item.productType,
                itemId: item.itemId,
                name: item.name,
                price: unitPrice,
                patientMultiplier,
                totalPrice: unitPrice * patientMultiplier
            });
        }

        const multipliedTotal = baseTestsTotal * patientMultiplier;

        // ✅ 1. SUBSCRIPTION PERCENTAGE DISCOUNT ON LAB TESTS (labTest %)
        const testDiscountInfo = await checkAndApplyServiceDiscount(userId, 'labTest', multipliedTotal);
        const subscriptionTestDiscount = testDiscountInfo.discountAmount;
        const amountAfterTestSubDiscount = Math.max(0, multipliedTotal - subscriptionTestDiscount);

        // 2. Dynamic Home Collection & Fast Report Charges
        let standardHomeCollectionCharge = 0;
        let fastReportCharge = 0;
        const isFastReporting = String(isRapid) === 'true';

        const deliveryConfig = await DeliveryCharge.findOne({ vendorId: labId, vendorType: 'Lab' });
        const baseHomeFee = Number(deliveryConfig?.fixedPrice !== undefined ? deliveryConfig.fixedPrice : 89);
        const baseDistance = Number(deliveryConfig?.fixedDistance || 5);
        const pricePerKm = Number(deliveryConfig?.pricePerKM || 15);
        const freeThreshold = Number(deliveryConfig?.freeDeliveryThreshold || 499);
        const fastReportExtraFee = Number(deliveryConfig?.fastDeliveryExtra !== undefined ? deliveryConfig.fastDeliveryExtra : 150);

        if (collectionType === 'Home Collection') {
            let distance = 0;
            if (userLat && userLng) {
                const lab = await Lab.findById(labId).select('location').lean();
                if (lab?.location?.lat && lab?.location?.lng) {
                    distance = await getDistance(Number(userLat), Number(userLng), lab.location.lat, lab.location.lng);
                }
            }

            let calculatedFee = baseHomeFee;
            if (distance > baseDistance) {
                calculatedFee += Math.round((distance - baseDistance) * pricePerKm);
            }

            if (freeThreshold > 0 && multipliedTotal >= freeThreshold) {
                standardHomeCollectionCharge = 0;
            } else {
                standardHomeCollectionCharge = calculatedFee;
            }
        }

        if (isFastReporting) {
            fastReportCharge = fastReportExtraFee;
        }

        // ✅ 3. HOME COLLECTION: Priority 1 -> Free Count | Priority 2 -> labDelivery % Off
        let deliveryBenefit = { isApplied: false, hasActiveSubscription: false, isBenefitExhausted: false, remainingCount: 0, planName: "" };
        let deliveryDiscountInfo = { isDiscountApplied: false, discountPercent: 0, discountAmount: 0 };
        let finalHomeCollectionCharge = 0;

        if (collectionType === 'Home Collection' && standardHomeCollectionCharge > 0) {
            deliveryBenefit = await checkAndApplyBenefit(userId, 'freeLabDeliveriesCount', standardHomeCollectionCharge);
            if (deliveryBenefit.isApplied) {
                finalHomeCollectionCharge = 0; // Free quota applied
            } else {
                deliveryDiscountInfo = await checkAndApplyServiceDiscount(userId, 'labDelivery', standardHomeCollectionCharge);
                finalHomeCollectionCharge = deliveryDiscountInfo.finalAmount;
            }
        }

        // 4. Coupon Discount
        let couponDiscount = 0;
        let validCouponId = null;

        if (couponCode && typeof couponCode === 'string' && couponCode.trim() !== '' && couponCode !== 'undefined') {
            const cleanCode = couponCode.trim().toUpperCase();
            const coupon = await Coupon.findOne({
                couponName: cleanCode,
                isActive: true,
                expiryDate: { $gte: new Date() }
            });

            if (coupon && multipliedTotal >= coupon.minOrderAmount) {
                if (!coupon.vendorId || String(coupon.vendorId) === String(labId) || coupon.vendorType === 'All' || coupon.vendorType === 'Lab') {
                    couponDiscount = Math.min(
                        Math.round((amountAfterTestSubDiscount * coupon.discountPercentage) / 100),
                        coupon.maxDiscount,
                        amountAfterTestSubDiscount
                    );
                    validCouponId = coupon._id;
                }
            }
        }

        const totalSubscriptionDiscount = subscriptionTestDiscount + deliveryDiscountInfo.discountAmount;
        const isCodAvailable = await isCodEnabled('Lab', userId);
        const totalPayable = Math.max(
            0,
            Math.round((amountAfterTestSubDiscount - couponDiscount) + finalHomeCollectionCharge + fastReportCharge)
        );

        res.status(200).json({
            success: true,
            data: {
                labId,
                collectionType,
                patientMultiplier,
                isFastReporting,
                isCodAvailable,
                billSummary: {
                    baseTestsTotal: Math.round(baseTestsTotal),
                    patientMultiplier,
                    multipliedTotal: Math.round(multipliedTotal),
                    subscriptionTestDiscount: Math.round(subscriptionTestDiscount),
                    subscriptionTestDiscountPercent: testDiscountInfo.discountPercent,
                    subscriptionDeliveryDiscount: Math.round(deliveryDiscountInfo.discountAmount),
                    subscriptionDeliveryDiscountPercent: deliveryDiscountInfo.discountPercent,
                    totalSubscriptionDiscount: Math.round(totalSubscriptionDiscount),
                    couponDiscount: Math.round(couponDiscount),
                    couponId: validCouponId,
                    homeSampleCollectionCharge: finalHomeCollectionCharge,
                    originalHomeCollectionCharge: standardHomeCollectionCharge,
                    fastReportCharge: Math.round(fastReportCharge),
                    totalAmount: Math.round(totalPayable)
                },
                subscriptionBenefit: {
                    isApplied: deliveryBenefit.isApplied || testDiscountInfo.isDiscountApplied || deliveryDiscountInfo.isDiscountApplied,
                    hasActiveSubscription: deliveryBenefit.hasActiveSubscription || testDiscountInfo.hasActiveSubscription,
                    isBenefitExhausted: deliveryBenefit.isBenefitExhausted,
                    remainingCount: deliveryBenefit.remainingCount,
                    planName: testDiscountInfo.planName || deliveryBenefit.planName || "",
                    benefitField: "freeLabDeliveriesCount",
                    exhaustedMessage: deliveryBenefit.exhaustedMessage || "",
                    percentageApplied: {
                        labTestPercent: testDiscountInfo.discountPercent,
                        labTestDiscountAmount: testDiscountInfo.discountAmount,
                        labDeliveryPercent: deliveryDiscountInfo.discountPercent,
                        labDeliveryDiscountAmount: deliveryDiscountInfo.discountAmount
                    }
                },
                selectedPatients: rawPatients,
                address: parsedAddress,
                items: processedItems
            }
        });

    } catch (error) {
        console.error("checkoutLabBooking Error:", error);
        res.status(500).json({ success: false, message: error.message || "Internal Server Error in lab checkout." });
    }
};

const getUniqueMainCategories = async (req, res) => {
    try {
        const categories = await MasterLabTest.distinct("mainCategory", { isActive: true });
        res.json({
            success: true,
            data: categories // Output example: ["Pathology", "Radiology", "Cardiology", "Neurology"...]
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Helper to map patient IDs to full objects
async function mapPatients(userId, pids) {
    const user = await User.findById(userId);
    return pids.map(id => {
        if (id === 'Self') return { name: user.name, age: user.age || 25, gender: user.gender || 'Male', relation: 'Self' };
        const m = user.familyMember.id(id);
        return { patientId: id, name: m.memberName, age: m.age, gender: m.gender, relation: m.relation };
    });
}

// @desc    Finalize Lab Booking (Online vs COD with Status Machine & Dynamic Charges)
// @route   POST /user/labs/book
// @access  Private (User)
const bookLabTest = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "User not authenticated." });
        }

        const cart = await Cart.findOne({ userId });
        if (!cart || !cart.labCart || !cart.labCart.items || cart.labCart.items.length === 0) {
            return res.status(400).json({
                success: false,
                errorStep: "CART_EMPTY",
                message: "Your lab cart is empty. Please add tests or packages before booking."
            });
        }

        const labId = cart.labCart.labId;
        const collectionType = req.body.collectionType || 'Home Collection';

        let parsedAddress = null;
        try {
            if (typeof req.body.address === 'string') {
                parsedAddress = JSON.parse(req.body.address);
            } else if (typeof req.body.address === 'object') {
                parsedAddress = req.body.address;
            }
        } catch (e) {
            parsedAddress = null;
        }

        if (collectionType === 'Home Collection') {
            if (!parsedAddress || (!parsedAddress.houseNo && !parsedAddress.address) || !parsedAddress.city) {
                return res.status(400).json({
                    success: false,
                    errorStep: "ADDRESS_INCOMPLETE",
                    message: "Delivery address (houseNo/address, city, phone) is required for Home Collection."
                });
            }
        }

        let rawPatients = req.body.selectedPatients || req.body.patients || cart.labCart.selectedPatients || [];
        if (typeof rawPatients === 'string') {
            try { rawPatients = JSON.parse(rawPatients); } catch (e) { rawPatients = []; }
        }

        const patientMultiplier = Array.isArray(rawPatients) && rawPatients.length > 0 ? rawPatients.length : 1;

        let baseTestsTotal = 0;
        const testItems = [];
        const packageItems = [];

        for (const item of cart.labCart.items) {
            const unitPrice = Number(item.price || 0);
            baseTestsTotal += unitPrice;

            if (item.productType === 'LabPackage') {
                packageItems.push({
                    packageId: item.itemId,
                    name: item.name,
                    price: unitPrice,
                    precaution: ""
                });
            } else {
                testItems.push({
                    testId: item.itemId,
                    name: item.name,
                    price: unitPrice,
                    precaution: ""
                });
            }
        }

        const multipliedTotal = baseTestsTotal * patientMultiplier;

        // ✅ 1. Subscription % Discount on Tests
        const testDiscountInfo = await checkAndApplyServiceDiscount(userId, 'labTest', multipliedTotal);
        const subscriptionTestDiscount = testDiscountInfo.discountAmount;
        const amountAfterTestSubDiscount = Math.max(0, multipliedTotal - subscriptionTestDiscount);

        // 2. Logistics Charges
        let standardHomeCollectionCharge = 0;
        let fastReportCharge = 0;
        const isFastReporting = String(req.body.isRapid) === 'true';

        const deliveryConfig = await DeliveryCharge.findOne({ vendorId: labId, vendorType: 'Lab' });
        const baseHomeFee = Number(deliveryConfig?.fixedPrice !== undefined ? deliveryConfig.fixedPrice : 89);
        const freeThreshold = Number(deliveryConfig?.freeDeliveryThreshold || 499);
        const fastReportExtraFee = Number(deliveryConfig?.fastDeliveryExtra !== undefined ? deliveryConfig.fastDeliveryExtra : 150);

        if (collectionType === 'Home Collection') {
            if (freeThreshold > 0 && multipliedTotal >= freeThreshold) {
                standardHomeCollectionCharge = 0;
            } else {
                standardHomeCollectionCharge = baseHomeFee;
            }
        }

        if (isFastReporting) {
            fastReportCharge = fastReportExtraFee;
        }

        // ✅ 3. Home Collection: Free Quota OR labDelivery % Off
        let deliveryBenefit = { isApplied: false };
        let deliveryDiscountInfo = { discountPercent: 0, discountAmount: 0 };
        let finalHomeCollectionCharge = 0;

        if (collectionType === 'Home Collection' && standardHomeCollectionCharge > 0) {
            deliveryBenefit = await checkAndApplyBenefit(userId, 'freeLabDeliveriesCount', standardHomeCollectionCharge);
            if (deliveryBenefit.isApplied) {
                finalHomeCollectionCharge = 0;
            } else {
                deliveryDiscountInfo = await checkAndApplyServiceDiscount(userId, 'labDelivery', standardHomeCollectionCharge);
                finalHomeCollectionCharge = deliveryDiscountInfo.finalAmount;
            }
        }

        // 4. Coupon Discount
        let couponDiscount = 0;
        let appliedCouponObj = null;
        const couponCode = req.body.couponCode;

        if (couponCode && typeof couponCode === 'string' && couponCode.trim() !== '' && couponCode !== 'undefined') {
            const cleanCode = couponCode.trim().toUpperCase();
            const coupon = await Coupon.findOne({
                couponName: cleanCode,
                isActive: true,
                expiryDate: { $gte: new Date() }
            });

            if (coupon && multipliedTotal >= coupon.minOrderAmount) {
                if (!coupon.vendorId || String(coupon.vendorId) === String(labId) || coupon.vendorType === 'All' || coupon.vendorType === 'Lab') {
                    couponDiscount = Math.min(
                        Math.round((amountAfterTestSubDiscount * coupon.discountPercentage) / 100),
                        coupon.maxDiscount,
                        amountAfterTestSubDiscount
                    );
                    appliedCouponObj = {
                        couponId: coupon._id,
                        couponName: coupon.couponName,
                        discountPercentage: coupon.discountPercentage,
                        maxDiscount: coupon.maxDiscount
                    };
                }
            }
        }

        const totalSubscriptionDiscount = subscriptionTestDiscount + deliveryDiscountInfo.discountAmount;
        const totalAmount = Math.max(
            0,
            Math.round((amountAfterTestSubDiscount - couponDiscount) + finalHomeCollectionCharge + fastReportCharge)
        );

        const paymentMethod = req.body.paymentMethod || 'COD';
        const isCod = (paymentMethod === 'COD');

        if (isCod) {
            const codAllowed = await isCodEnabled('Lab', userId);
            if (!codAllowed) {
                return res.status(400).json({
                    success: false,
                    errorStep: "COD_DISABLED",
                    message: "Cash on Collection is currently disabled for this laboratory. Please pay online."
                });
            }
        }

        const bookingId = `ORD-${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;

        let finalAppointmentDate = new Date();
        if (req.body.appointmentDate && req.body.appointmentDate !== 'undefined' && req.body.appointmentDate !== 'null') {
            const parsedD = new Date(req.body.appointmentDate);
            if (!isNaN(parsedD.getTime())) finalAppointmentDate = parsedD;
        }

        let finalAppointmentTime = req.body.appointmentTime && req.body.appointmentTime !== 'undefined' && req.body.appointmentTime !== 'null'
            ? req.body.appointmentTime.trim()
            : "09:00 AM - 11:00 AM";

        let rzpOrder = null;
        if (!isCod && totalAmount > 0) {
            rzpOrder = await createRazorpayOrder(totalAmount, `rcpt_${bookingId}`);
        }

        const initialStatus = isCod ? 'Confirmed' : 'Pending';

        const newBooking = await LabBooking.create({
            bookingId,
            userId,
            labId,
            bookingType: 'Direct',
            patients: rawPatients.length > 0 ? rawPatients : [{ patientId: 'Self', name: req.user?.name || 'Self', age: 30, gender: 'Male' }],
            items: {
                tests: testItems,
                packages: packageItems
            },
            collectionType,
            address: parsedAddress || {},
            appointmentDate: finalAppointmentDate,
            appointmentTime: finalAppointmentTime,
            billSummary: {
                itemTotal: Math.round(multipliedTotal),
                itemDiscount: 0,
                appliedCoupon: appliedCouponObj,
                couponDiscount: Math.round(couponDiscount),
                subscriptionDiscount: Math.round(totalSubscriptionDiscount),
                subscriptionDiscountDetails: {
                    subscriptionId: testDiscountInfo.subscriptionId || deliveryBenefit.subId || deliveryDiscountInfo.subscriptionId || null,
                    planName: testDiscountInfo.planName || deliveryBenefit.planName || deliveryDiscountInfo.planName || "",
                    freeDeliveryQuotaUsed: Boolean(deliveryBenefit.isApplied),
                    testsDiscountPercent: testDiscountInfo.discountPercent || 0,
                    testsDiscountAmount: subscriptionTestDiscount || 0,
                    deliveryDiscountPercent: deliveryDiscountInfo.discountPercent || 0,
                    deliveryDiscountAmount: deliveryDiscountInfo.discountAmount || 0
                },
                homeVisitCharge: finalHomeCollectionCharge,
                distanceCharge: 0,
                rapidDeliveryCharge: Math.round(fastReportCharge),
                totalAmount
            },
            paymentMethod,
            paymentStatus: 'Pending',
            status: initialStatus,
            tracking: {
                otp: Math.floor(100000 + Math.random() * 900000).toString()
            }
        });

        if (isCod || totalAmount === 0) {
            if (deliveryBenefit.isApplied) {
                await deductBenefitCount(userId, 'freeLabDeliveriesCount');
            }

            if (appliedCouponObj?.couponId) {
                await Coupon.findByIdAndUpdate(appliedCouponObj.couponId, {
                    $push: { usedBy: { userId, usageCount: 1 } }
                });
            }

            await Cart.findOneAndUpdate(
                { userId },
                { $set: { "labCart.items": [], "labCart.labId": null, "labCart.categoryType": null, "labCart.selectedPatients": [] } }
            );

            try {
                await notifyAdminsAndVendor(
                    labId,
                    'lab',
                    "🧪 New Lab Booking Placed (COD)!",
                    `Booking #${bookingId} received for ₹${totalAmount}. Collection: ${collectionType}.`,
                    { bookingId: newBooking._id.toString(), orderId: bookingId, type: 'new_lab_booking' }
                );
            } catch (e) {}

            return res.status(201).json({
                success: true,
                message: "Lab booking placed successfully!",
                bookingId: newBooking.bookingId,
                pickupOtp: newBooking.tracking?.otp,
                data: newBooking
            });
        }

        return res.status(201).json({
            success: true,
            message: "Razorpay order initialized. Complete payment to confirm booking.",
            key_id: process.env.RAZORPAY_KEY_ID,
            amount: rzpOrder.amount,
            razorpayOrderId: rzpOrder.id,
            bookingId: newBooking.bookingId,
            bookingMongoId: newBooking._id,
            status: "Pending",
            data: newBooking
        });

    } catch (error) {
        console.error("bookLabTest Error:", error);
        res.status(500).json({ success: false, message: error.message || "Internal Server Error in lab booking." });
    }
};


// Helper: Clean relative path for images/files (agar pehle se top par add nahi kiya hai toh rakhein)
const formatLabAssetPath = (filePath) => {
    if (!filePath || typeof filePath !== 'string') return null;
    if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath;
    let clean = filePath.replace(/\\/g, '/').replace(/^public\//, '');
    if (!clean.startsWith('/')) clean = '/' + clean;
    return clean;
};

// =========================================================================
// 1. UPLOAD PRESCRIPTION FLOW (Syncs both LabBooking & LabPrescriptionRequest)
// @route   POST /user/labs/upload-prescription
// =========================================================================
const uploadPrescriptionFlow = async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        let { labId, patients, collectionType, address, appointmentDate, appointmentTime } = req.body;

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "Please upload prescription image" });
        }

        if (typeof patients === 'string') {
            try { patients = JSON.parse(patients); } catch (e) { patients = []; }
        }
        if (typeof address === 'string') {
            try { address = JSON.parse(address); } catch (e) { address = {}; }
        }

        const images = req.files.map(f => formatLabAssetPath(f.path));

        const presc = await Prescription.create({
            userId,
            prescriptionImages: images,
            isManualUpload: true
        });

        const bookingCode = `ORD-PR-${crypto.randomInt(1000, 9999)}`;
        const requestCode = `HK-LREQ-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;

        const booking = await LabBooking.create({
            bookingId: bookingCode,
            userId,
            labId,
            patients: Array.isArray(patients) ? patients : [],
            collectionType: collectionType || 'Home Collection',
            address: address || {},
            appointmentDate: appointmentDate ? new Date(appointmentDate) : new Date(),
            appointmentTime: appointmentTime || "09:00 AM - 11:00 AM",
            prescriptionId: presc._id,
            bookingType: 'Prescription-Based',
            status: 'Under Review'
        });

        // Direct link saved via bookingId & bookingCode
        const prescReq = await LabPrescriptionRequest.create({
            requestId: requestCode,
            userId,
            labId,
            prescriptionImage: images[0],
            collectionType: collectionType || 'Home Collection',
            appointmentDate: booking.appointmentDate,
            appointmentTime: booking.appointmentTime,
            patients: Array.isArray(patients) ? patients : [],
            address: address || {},
            requestedTests: [],
            bookingId: booking._id,
            bookingCode: booking.bookingId,
            status: 'Pending Review'
        });

        try {
            await notifyAdminsAndVendor(
                labId,
                'lab',
                "New Lab Prescription Inquiry!",
                `Prescription upload for inquiry #${booking.bookingId} is pending manual review.`,
                { bookingId: booking._id.toString(), requestId: prescReq.requestId, type: 'lab_prescription_review' }
            );
        } catch (e) {}

        res.json({
            success: true,
            message: "Lab will review and suggest tests",
            bookingId: booking.bookingId,
            requestId: prescReq.requestId,
            data: prescReq
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 1. GET MY BOOKINGS (Lightweight Card Summary View)
// @route   GET /user/labs/my-bookings
// @access  Private (User)
// =========================================================================
const getMyBookings = async (req, res) => {
    try {
        const userId = req.user.id;
        const { tab = 'Active', page = 1, limit = 20 } = req.query;

        const pageNum = parseInt(page) || 1;
        const limitNum = parseInt(limit) || 20;
        const skip = (pageNum - 1) * limitNum;

        let query = { userId };

        // Support both Direct & Prescription-based active lifecycles
        if (tab === 'Active' || tab === 'Upcoming') {
            query.status = { 
                $in: [
                    'Prescription Uploaded',
                    'Under Review',
                    'Tests Added',
                    'Pending',
                    'Confirmed', 
                    'Phlebotomist Assigned', 
                    'Arrived', 
                    'Sample Collected', 
                    'Sample on the way to lab', 
                    'Sample Delivered to Lab', 
                    'Sample Deposited', 
                    'Testing', 
                    'Report Generated'
                ] 
            };
        } else if (tab === 'History' || tab === 'Completed') {
            query.status = { $in: ['Completed', 'Cancelled', 'No-Show'] };
        }

        const [total, bookings] = await Promise.all([
            LabBooking.countDocuments(query),
            LabBooking.find(query)
                .populate('labId', 'name city profileImage phone')
                .populate('phlebotomistId', 'name phone vehicleNumber')
                .populate('items.tests.testId', 'testName')
                .populate('items.packages.packageId', 'packageName')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        // Helper to format web-friendly image path
        const formatImg = (p) => p ? '/' + p.replace(/\\/g, '/').replace(/^public\//, '') : null;

        // 🌟 Concise summary format for mobile & web cards
        const formattedBookings = bookings.map(b => {
            const testNames = (b.items?.tests || []).map(t => t.name || t.testId?.testName).filter(Boolean);
            const packageNames = (b.items?.packages || []).map(p => p.name || p.packageId?.packageName).filter(Boolean);
            const allItems = [...testNames, ...packageNames];

            return {
                _id: b._id,
                bookingId: b.bookingId,
                bookingType: b.bookingType,
                collectionType: b.collectionType,
                status: b.status,
                appointmentDate: b.appointmentDate,
                appointmentTime: b.appointmentTime,
                lab: {
                    _id: b.labId?._id || null,
                    name: b.labId?.name || "Diagnostic Lab",
                    city: b.labId?.city || "",
                    phone: b.labId?.phone || "",
                    profileImage: formatImg(b.labId?.profileImage)
                },
                patientsSummary: {
                    primaryPatientName: b.patients?.[0]?.name || "Self",
                    totalPatients: b.patients?.length || 1
                },
                itemsSummary: {
                    totalItems: allItems.length,
                    displayNames: allItems.slice(0, 2),
                    hasMore: allItems.length > 2
                },
                totalAmount: b.billSummary?.totalAmount || 0,
                paymentMethod: b.paymentMethod,
                paymentStatus: b.paymentStatus,
                isRapid: (b.billSummary?.rapidDeliveryCharge || 0) > 0,
                phlebotomist: b.phlebotomistId ? {
                    name: b.phlebotomistId.name,
                    phone: b.phlebotomistId.phone,
                    vehicleNumber: b.phlebotomistId.vehicleNumber
                } : null,
                pickupOtp: b.tracking?.otp || null,
                isAllReportsUploaded: b.status === 'Completed',
                hasAnyReport: (b.patientReports && b.patientReports.length > 0) || Boolean(b.reportFile),
                reportIsReady: Boolean(b.reportIsReady || b.status === 'Report Generated' || b.status === 'Completed'),
                reportReadyAt: b.reportReadyAt || null,
                createdAt: b.createdAt
            };
        });

        res.status(200).json({
            success: true,
            total,
            count: formattedBookings.length,
            currentPage: pageNum,
            totalPages: Math.ceil(total / limitNum),
            tab,
            data: formattedBookings
        });
    } catch (error) {
        console.error("Get My Bookings Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// =========================================================================
// 2. GET FULL BOOKING DETAILS WITH DYNAMIC TIMELINE TRACKING
// @route   GET /user/labs/details/:id/track
// @access  Private (User)
// =========================================================================
const getBookingDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(id);
        const query = {
            userId,
            ...(isObjectId ? { _id: id } : { bookingId: String(id).trim() })
        };

        const booking = await LabBooking.findOne(query)
            .populate('labId', 'name address city state phone profileImage email location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
            .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
            .populate('items.tests.testId', 'testName mainCategory sampleType reportTime discountPrice amount parameters')
            .populate('items.packages.packageId', 'packageName mainCategory sampleTypes reportTime offerPrice mrp tests')
            .lean();

        if (!booking) {
            return res.status(404).json({ success: false, message: "Lab booking record not found." });
        }

        // 1. Multi-Patient Reports Mapping
        const patientsWithReports = (booking.patients || []).map(p => {
            const matchedReport = (booking.patientReports || []).find(pr => String(pr.patientId) === String(p.patientId));
            return {
                patientId: p.patientId,
                name: p.name,
                age: p.age,
                gender: p.gender,
                relation: p.relation,
                hasReport: Boolean(matchedReport?.reportFile || p.medicalReport),
                reportUrl: matchedReport?.reportFile || p.medicalReport || null
            };
        });

        // 2. 🌟 DYNAMIC TIMELINE TRACKER BUILDER (Supports all 14 booking statuses)
        const isCancelled = booking.status === 'Cancelled';
        const isPrescription = booking.bookingType === 'Prescription-Based';
        const isVisitLab = booking.collectionType === 'Visit Lab';

        let milestoneSteps = [];

        // Prescription-Based Prefix Steps
        if (isPrescription) {
            milestoneSteps.push(
                { 
                    key: 'Prescription Uploaded', 
                    title: 'Prescription Uploaded', 
                    desc: 'Prescription uploaded for doctor/lab audit.', 
                    timestamp: booking.createdAt 
                },
                { 
                    key: 'Under Review', 
                    title: 'Under Review', 
                    desc: 'Laboratory is verifying prescribed tests.', 
                    timestamp: null 
                },
                { 
                    key: 'Tests Added', 
                    title: 'Tests Quoted', 
                    desc: 'Diagnostic tests identified and bill quotation prepared.', 
                    timestamp: null 
                },
                { 
                    key: 'Pending', 
                    title: 'Awaiting Payment', 
                    desc: 'Awaiting patient payment to proceed.', 
                    timestamp: null 
                }
            );
        }

        // Confirmed Step (Common)
        milestoneSteps.push({
            key: 'Confirmed',
            title: 'Booking Confirmed',
            desc: isVisitLab ? 'Appointment confirmed for center walk-in visit.' : 'Booking confirmed for home sample collection.',
            timestamp: booking.createdAt
        });

        // Home Collection Phlebotomist Steps
        if (!isVisitLab) {
            milestoneSteps.push(
                { 
                    key: 'Phlebotomist Assigned', 
                    title: 'Phlebotomist Assigned', 
                    desc: 'Phlebotomist assigned to collect your sample.', 
                    timestamp: booking.startedAt ? null : null 
                },
                { 
                    key: 'Arrived', 
                    title: 'Phlebotomist Arrived', 
                    desc: 'Phlebotomist reached your pickup address.', 
                    timestamp: booking.arrivedAt || null 
                },
                { 
                    key: 'Sample Collected', 
                    title: 'Sample Collected', 
                    desc: 'Diagnostic sample successfully drawn and barcoded.', 
                    timestamp: booking.collectedAt || null 
                },
                { 
                    key: 'Sample on the way to lab', 
                    title: 'Sample In-Transit', 
                    desc: 'Specimen in temperature-controlled transit to laboratory.', 
                    timestamp: booking.sampleTransitStartedAt || null 
                }
            );
        }

        // Lab Testing & Report Steps
        milestoneSteps.push(
            { 
                key: 'Sample Delivered to Lab', 
                title: 'Delivered to Lab', 
                desc: 'Specimen safely received at laboratory accessioning desk.', 
                timestamp: booking.sampleDeliveredToLabAt || booking.depositedAt || null 
            },
            { 
                key: 'Testing', 
                title: 'Testing in Progress', 
                desc: 'Specimen loaded onto automated analyzer for testing.', 
                timestamp: null 
            },
            { 
                key: 'Report Generated', 
                title: 'Report Generated', 
                desc: 'Results recorded by laboratory pathologist.', 
                timestamp: booking.reportReadyAt || null 
            },
            { 
                key: 'Completed', 
                title: 'Completed', 
                desc: 'All diagnostic test reports are ready for download.', 
                timestamp: null 
            }
        );

        // Map status aliases ('Sample Deposited' maps to 'Sample Delivered to Lab')
        const statusAliasMap = { 'Sample Deposited': 'Sample Delivered to Lab' };
        const activeKey = statusAliasMap[booking.status] || booking.status;
        const currentIdx = milestoneSteps.findIndex(s => s.key === activeKey);

        const timeline = milestoneSteps.map((step, idx) => {
            const isCompleted = currentIdx !== -1 ? idx <= currentIdx : false;
            const isCurrent = step.key === activeKey;
            return {
                stepNumber: idx + 1,
                statusKey: step.key,
                title: step.title,
                description: step.desc,
                timestamp: step.timestamp || (isCurrent ? booking.updatedAt : null),
                isCompleted: !isCancelled && isCompleted,
                isCurrent: !isCancelled && isCurrent
            };
        });

        // Append Cancelled milestone if order was cancelled
        if (isCancelled) {
            timeline.push({
                stepNumber: timeline.length + 1,
                statusKey: 'Cancelled',
                title: 'Booking Cancelled',
                description: booking.cancelReason || 'Booking was cancelled.',
                timestamp: booking.updatedAt,
                isCompleted: true,
                isCurrent: true,
                isFailed: true
            });
        }

        return res.status(200).json({
            success: true,
            data: {
                ...booking,
                trackingTimeline: {
                    currentStatus: booking.status,
                    currentStepNumber: isCancelled ? timeline.length : (currentIdx !== -1 ? currentIdx + 1 : 1),
                    totalSteps: timeline.length,
                    isCancelled,
                    steps: timeline
                },
                reportFile: booking.reportFile,
                patientReports: booking.patientReports || [],
                patientsWithReports,
                isAllReportsUploaded: booking.status === 'Completed',
                reportIsReady: Boolean(booking.reportIsReady || booking.status === 'Report Generated' || booking.status === 'Completed'),
                reportReadyAt: booking.reportReadyAt || null
            }
        });

    } catch (error) {
        console.error("Get Lab Booking Details Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 3. CANCEL LAB BOOKING (Anti-Sample Loss Guard + Refund Initiation)
// @route   PUT /user/labs/cancel/:id
// @access  Private (User)
// =========================================================================
const cancelBooking = async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;
        const userId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(id);
        const query = {
            ...(isObjectId ? { _id: id } : { bookingId: String(id).trim() }),
            userId
        };

        const booking = await LabBooking.findOne(query);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking record not found." });
        }

        // 🚨 STRICT BUSINESS GUARD: Cannot cancel once blood sample has been drawn!
        const nonCancellableStatuses = [
            'Sample Collected', 
            'Sample on the way to lab', 
            'Sample Delivered to Lab', 
            'Sample Deposited', 
            'Testing', 
            'Report Generated', 
            'Completed'
        ];

        if (nonCancellableStatuses.includes(booking.status)) {
            return res.status(400).json({
                success: false,
                errorType: "SAMPLE_ALREADY_COLLECTED",
                message: `Cancellation Denied: Your blood/diagnostic specimen has already been drawn (Current Status: '${booking.status}'). The diagnostic procedure cannot be cancelled.`
            });
        }

        if (booking.status === 'Cancelled' || booking.status === 'No-Show') {
            return res.status(400).json({ 
                success: false, 
                message: `This booking is already marked as '${booking.status}'.` 
            });
        }

        // Release Phlebotomist if one was assigned
        if (booking.phlebotomistId) {
            await Driver.findByIdAndUpdate(booking.phlebotomistId, { 
                $set: { status: 'Available', isOnline: true } 
            });
        }

        booking.status = 'Cancelled';
        booking.cancelReason = reason ? String(reason).trim() : "Cancelled by patient before sample collection.";
        
        // Auto-queue refund if paid online
        if (booking.paymentStatus === 'Paid') {
            booking.paymentStatus = 'Refund-Initiated';
        }

        // Refund subscription free delivery quota if one was consumed
        if (booking.billSummary?.deliveryCharge === 0 && booking.collectionType === 'Home Collection') {
            await refundBenefitCount(userId, 'freeLabDeliveriesCount');
        }

        await booking.save();

        // Push Alert to Lab Vendor
        try {
            await sendPushNotification(
                booking.labId,
                'lab',
                "Booking Cancelled by Patient",
                `Booking #${booking.bookingId} was cancelled by the patient before sample collection. Reason: "${booking.cancelReason}".`,
                { bookingId: booking._id.toString(), type: 'lab_booking_cancelled' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Lab booking cancelled successfully before sample collection. Refund initiated if paid online.",
            bookingId: booking.bookingId,
            status: booking.status,
            cancelReason: booking.cancelReason,
            paymentStatus: booking.paymentStatus
        });
    } catch (error) {
        console.error("Cancel Booking Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 9. CONFIRM SUGGESTED TESTS (Prescription Flow - Replacing confirmPrescriptionBooking)
const confirmPrescriptionBooking = async (req, res) => {
    try {
        const { bookingId, appointmentDate, appointmentTime, address, paymentMethod, couponCode } = req.body;
        
        const booking = await LabBooking.findOne({ _id: bookingId, userId: req.user.id });
        if (!booking || booking.status !== 'Tests Added') {
            return res.status(400).json({ message: "Invalid booking or tests not yet added by Lab" });
        }

        const bill = await calculateBill(
            booking.labId, 
            booking.items, 
            booking.patients.length, 
            booking.collectionType, 
            couponCode, 
            false 
        );

        let rzpOrder = null;
        if (paymentMethod !== 'COD') {
            rzpOrder = await createRazorpayOrder(bill.totalAmount, `receipt_${booking.bookingId}`);
        }

        booking.appointmentDate = appointmentDate;
        booking.appointmentTime = appointmentTime;
        booking.address = address;
        booking.billSummary = bill;
        booking.paymentMethod = paymentMethod;
        booking.status = paymentMethod === 'COD' ? 'Confirmed' : 'Pending';
        booking.paymentStatus = 'Pending';
        
        await booking.save();

        if (paymentMethod === 'COD') {
            // 🚨 Trigger Notification for Prescription Bookings Confirmed via COD
            await notifyAdminsAndVendor(
                booking.labId,
                'lab',
                "Prescription Booking Confirmed (COD)!",
                `Prescription order #${booking.bookingId} has been successfully confirmed.`,
                { bookingId: booking._id.toString(), type: 'new_lab_booking' }
            );

            return res.json({ success: true, message: "Booking confirmed!", data: booking });
        }

        res.json({
            success: true,
            message: "Razorpay order created for prescription booking.",
            key_id: process.env.RAZORPAY_KEY_ID,
            amount: rzpOrder.amount,
            razorpayOrderId: rzpOrder.id,
            appointmentId: booking._id
        });

    } catch (error) { res.status(500).json({ message: error.message }); }
};


// endpoint: POST /user/labs/verify-payment
const verifyLabPayment = async (req, res) => {
    console.log(`\n==================================================================`);
    console.log(`💳 [DEBUG: verifyLabPayment] -> INCOMING PAYMENT VERIFICATION`);
    console.log(`👤 User ID        :`, req.user?.id || req.user?._id);
    console.log(`📦 Request Body   :`, JSON.stringify(req.body, null, 2));
    console.log(`==================================================================`);

    try {
        const userId = req.user?.id || req.user?._id;
        if (!userId) {
            return res.status(401).json({ success: false, message: "User not authenticated." });
        }

        // Universal Body Resolver (Supports root keys and nested SDK callbacks)
        let body = req.body || {};
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch (e) {}
        }
        if (body.response && typeof body.response === 'object') {
            body = { ...body, ...body.response };
        }
        if (body.data && typeof body.data === 'object') {
            body = { ...body, ...body.data };
        }
        if (body.paymentDetails && typeof body.paymentDetails === 'object') {
            body = { ...body, ...body.paymentDetails };
        }

        const rzpPaymentId = body.razorpay_payment_id ||
                             body.razorpayPaymentId ||
                             body.paymentId ||
                             body.payment_id;

        const rzpOrderId = body.razorpay_order_id ||
                           body.razorpayOrderId ||
                           body.orderId ||
                           body.order_id;

        const rzpSignature = body.razorpay_signature ||
                             body.razorpaySignature ||
                             body.signature;

        const targetBookingId = body.bookingId ||
                                body.bookingMongoId ||
                                body.appointmentId ||
                                body.id ||
                                body._id;

        if (!rzpPaymentId) {
            console.error("❌ [DEBUG: verifyLabPayment] Failed: Missing razorpayPaymentId / razorpay_payment_id");
            return res.status(400).json({
                success: false,
                errorStep: "MISSING_PAYMENT_ID",
                message: "Missing payment transaction ID (razorpayPaymentId / razorpay_payment_id)."
            });
        }

        // Find Target Booking Document
        const isObjectId = mongoose.isValidObjectId(targetBookingId);
        const searchConditions = [];

        if (isObjectId) {
            searchConditions.push({ _id: new mongoose.Types.ObjectId(targetBookingId) });
        }
        if (targetBookingId) {
            searchConditions.push({ bookingId: String(targetBookingId).trim() });
        }
        if (rzpOrderId) {
            searchConditions.push({ "paymentDetails.razorpayOrderId": String(rzpOrderId).trim() });
        }

        let booking = null;
        if (searchConditions.length > 0) {
            booking = await LabBooking.findOne({
                userId,
                $or: searchConditions
            });
        }

        // Fallback: Find user's most recent Pending lab booking
        if (!booking) {
            booking = await LabBooking.findOne({
                userId,
                status: 'Pending',
                paymentStatus: 'Pending'
            }).sort({ createdAt: -1 });
        }

        if (!booking) {
            console.error("❌ [DEBUG: verifyLabPayment] Failed: No booking found for verification.");
            return res.status(404).json({
                success: false,
                errorStep: "BOOKING_NOT_FOUND",
                message: "Lab booking record not found for verification."
            });
        }

        console.log(`✅ [DEBUG: verifyLabPayment] Step 1: Found Booking #${booking.bookingId} (ID: ${booking._id})`);

        const wasAlreadyPaid = booking.paymentStatus === 'Paid';

        // Cryptographic Signature Verification
        let isVerified = false;
        if (rzpOrderId && rzpSignature) {
            isVerified = verifyRazorpaySignature(rzpOrderId, rzpPaymentId, rzpSignature);
        }

        // Dev sandbox bypass
        if (!isVerified && (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV)) {
            console.warn("⚠️ [DEV NOTICE]: Razorpay signature check bypassed in development environment.");
            isVerified = true;
        }

        if (!isVerified && process.env.NODE_ENV === 'production') {
            console.error("❌ [DEBUG: verifyLabPayment] Failed: Signature Mismatch in Production.");
            return res.status(400).json({
                success: false,
                errorStep: "SIGNATURE_MISMATCH",
                message: "Payment signature verification failed. Invalid transaction signature."
            });
        }

        // Map Payment Record
        let paymentRecord = null;
        try {
            if (rzpSignature) {
                paymentRecord = await fetchAndMapRazorpayPayment(rzpPaymentId, rzpSignature);
            }
        } catch (fetchErr) {
            console.warn("⚠️ Razorpay fetch details warning:", fetchErr.message);
        }

        if (!paymentRecord) {
            paymentRecord = {
                razorpayPaymentId: rzpPaymentId,
                razorpayOrderId: rzpOrderId || "",
                razorpaySignature: rzpSignature || "",
                method: 'Online',
                amount: Number(booking.billSummary?.totalAmount || 0),
                currency: "INR",
                status: 'captured',
                paidAt: new Date()
            };
        }

        // Save Booking Status
        booking.status = 'Confirmed';
        booking.paymentStatus = 'Paid';
        booking.paymentMethod = paymentRecord.method || 'Online';
        booking.paymentDetails = paymentRecord;
        booking.tracking = {
            otp: booking.tracking?.otp || Math.floor(100000 + Math.random() * 900000).toString()
        };
        await booking.save();

        console.log(`✅ [DEBUG: verifyLabPayment] Step 2: Booking #${booking.bookingId} successfully confirmed & saved.`);

        // ✅ ADDED: Deduct Subscription Free Delivery Quota only if freeDeliveryQuotaUsed is true (and prevent double deduction)
        if (!wasAlreadyPaid && booking.billSummary?.subscriptionDiscountDetails?.freeDeliveryQuotaUsed) {
            await deductBenefitCount(userId, 'freeLabDeliveriesCount');
            console.log(`✨ [DEBUG: verifyLabPayment] Deducted 1 free lab delivery count.`);
        }

        // Update Coupon Usage
        if (!wasAlreadyPaid && booking.billSummary?.appliedCoupon?.couponId) {
            await Coupon.findByIdAndUpdate(booking.billSummary.appliedCoupon.couponId, {
                $push: { usedBy: { userId, usageCount: 1 } }
            });
        }

        // Auto-Clear Lab Cart
        await Cart.findOneAndUpdate(
            { userId },
            {
                $set: {
                    "labCart.items": [],
                    "labCart.labId": null,
                    "labCart.categoryType": null,
                    "labCart.selectedPatients": []
                }
            }
        );
        console.log(`🧹 [DEBUG: verifyLabPayment] Lab cart cleared.`);

        // Real-Time Notification to Lab
        if (!wasAlreadyPaid) {
            try {
                await notifyAdminsAndVendor(
                    booking.labId,
                    'lab',
                    "🧪 New Lab Booking Paid & Confirmed!",
                    `Booking #${booking.bookingId} for ₹${booking.billSummary.totalAmount} has been confirmed.`,
                    { bookingId: booking._id.toString(), orderId: booking.bookingId, type: 'new_lab_booking' }
                );
            } catch (notifErr) {}
        }

        return res.status(200).json({
            success: true,
            message: "Payment successfully verified and lab booking confirmed!",
            bookingId: booking.bookingId,
            pickupOtp: booking.tracking.otp,
            data: booking
        });

    } catch (error) {
        console.error("🚨 [DEBUG: verifyLabPayment EXCEPTION]:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Internal Server Error during payment verification."
        });
    }
};

// 10. ADD RATING & REVIEW
const rateLabOrder = async (req, res) => {
    try {
        const { bookingId, rating, comment } = req.body;
        
        // Ensure rating is valid
        if (!rating || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: "Valid rating (1 to 5) is required." });
        }

        const booking = await LabBooking.findById(bookingId);

        if (!booking || booking.status !== 'Completed') {
            return res.status(400).json({ success: false, message: "You can only rate completed lab bookings." });
        }

        // A. Duplicate review validation check
        const existingReview = await Review.findOne({ userId: req.user.id, orderId: bookingId });
        if (existingReview) {
            return res.status(400).json({ success: false, message: "You have already submitted a review for this diagnostic order." });
        }

        // B. Create Polymorphic Review record
        await Review.create({
            userId: req.user.id,
            userName: req.user.name || "Verified User",
            targetId: booking.labId, // Target Lab ID
            targetType: 'Lab', // Polymorphic reference tag
            orderId: bookingId,
            rating,
            comment: comment || ""
        });

        // C. Dynamic Aggregation: Recalculate average rating & total reviews
        const stats = await Review.aggregate([
            { $match: { targetId: booking.labId, targetType: 'Lab' } },
            {
                $group: {
                    _id: null,
                    averageRating: { $avg: "$rating" },
                    totalReviews: { $sum: 1 }
                }
            }
        ]);

        if (stats.length > 0) {
            const newRating = Number(stats[0].averageRating.toFixed(1));
            const totalReviews = stats[0].totalReviews;

            // Cache metrics in Lab document for ultra-fast listings reads
            await Lab.findByIdAndUpdate(booking.labId, {
                rating: newRating,
                totalReviews: totalReviews
            });
        }

        res.json({ success: true, message: "Thank you for sharing your diagnostics experience!" });

    } catch (error) { 
        console.error("Rate Lab Order Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// --- 11. GET UNIVERSAL PAGINATED REVIEWS (Strictly 25 items per page) ---
// GET /user/labs/reviews/:targetType/:targetId?page=1
const getPaginatedReviews = async (req, res) => {
    try {
        const { targetType, targetId } = req.params; // targetType e.g., 'Lab', 'Doctor', 
        const page = parseInt(req.query.page) || 1;
        const limit = 25; // strictly paginated by 25 as requested
        const skip = (page - 1) * limit;

        // Validation for Polymorphic target Types
        const allowedTypes = ['Doctor', 'Lab', 'Pharmacy',  'Ambulance', 'Driver'];
        if (!allowedTypes.includes(targetType)) {
            return res.status(400).json({ success: false, message: "Invalid target type for reviews." });
        }

        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ success: false, message: "Invalid target ID." });
        }

        const query = {
            targetId: new mongoose.Types.ObjectId(targetId),
            targetType: targetType
        };

        // Parallel count and find operations
        const [reviews, total] = await Promise.all([
            Review.find(query)
                .select('userName rating comment createdAt')
                .sort({ createdAt: -1 }) // Newest reviews first
                .skip(skip)
                .limit(limit)
                .lean(),
            Review.countDocuments(query)
        ]);

        res.json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            limit,
            data: reviews
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// Helper mapping for polymorphic models updates
const getModelByTargetType = (type) => {
    const models = {
        'Doctor': Doctor,
        
        'Lab': Lab,
        'Pharmacy': Pharmacy,
        
        'Ambulance': Ambulance,
        'Driver': Driver
    };
    return models[type] || null;
};


// --- DYNAMIC RATING RECALCULATOR HELPER ---
const recalculateTargetRating = async (targetId, targetType) => {
    const stats = await Review.aggregate([
        { $match: { targetId: new mongoose.Types.ObjectId(targetId), targetType } },
        {
            $group: {
                _id: null,
                averageRating: { $avg: "$rating" },
                totalReviews: { $sum: 1 }
            }
        }
    ]);

    if (stats.length > 0) {
        const newRating = Number(stats[0].averageRating.toFixed(1));
        const totalReviews = stats[0].totalReviews;

        const TargetModel = getModelByTargetType(targetType);
        if (TargetModel) {
            await TargetModel.findByIdAndUpdate(targetId, {
                rating: newRating,
                totalReviews: totalReviews
            });
        }
    }
};

// --- 13. UPDATE REVIEW VIA ORDER ID (Figma: Edit feedback from Order history) ---
// PUT /user/labs/review/update-by-order/:orderId
const updateReviewByOrderId = async (req, res) => {
    try {
        const { orderId } = req.params; // Booking/Order MongoDB _id
        const { rating, comment } = req.body;

        if (rating && (rating < 1 || rating > 5)) {
            return res.status(400).json({ success: false, message: "Valid rating (1 to 5) is required." });
        }

        if (!mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: "Invalid order/booking ID format." });
        }

        // Find review directly using orderId and userId
        const review = await Review.findOne({ orderId: new mongoose.Types.ObjectId(orderId), userId: req.user.id });
        if (!review) {
            return res.status(404).json({ success: false, message: "No review found registered for this order." });
        }

        // Apply changes
        if (rating) review.rating = rating;
        if (comment !== undefined) review.comment = comment;
        await review.save();

        // Recalculate average rating for the target vendor
        await recalculateTargetRating(review.targetId, review.targetType);

        res.json({
            success: true,
            message: "Review successfully updated via Order ID and ratings synchronized.",
            data: review
        });

    } catch (error) {
        console.error("Update Review By Order Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// --- 14. UPDATE REVIEW VIA VENDOR/TARGET ID & ORDER ID ---
// PUT /user/labs/review/update-by-vendor/:targetId
const updateReviewByVendorId = async (req, res) => {
    try {
        const { targetId } = req.params; // Vendor/Target MongoDB _id
        const { orderId, rating, comment } = req.body; // Order ID passed in body

        if (!mongoose.Types.ObjectId.isValid(targetId) || !mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: "Invalid dynamic ObjectId formats." });
        }

        if (rating && (rating < 1 || rating > 5)) {
            return res.status(400).json({ success: false, message: "Valid rating (1 to 5) is required." });
        }

        // Find review using targetId, orderId and userId
        const review = await Review.findOne({
            targetId: new mongoose.Types.ObjectId(targetId),
            orderId: new mongoose.Types.ObjectId(orderId),
            userId: req.user.id
        });

        if (!review) {
            return res.status(404).json({ success: false, message: "No matching review found for this vendor and order." });
        }

        // Apply changes
        if (rating) review.rating = rating;
        if (comment !== undefined) review.comment = comment;
        await review.save();

        // Recalculate average rating for the target vendor
        await recalculateTargetRating(review.targetId, review.targetType);

        res.json({
            success: true,
            message: "Review successfully updated via Vendor ID and ratings synchronized.",
            data: review
        });

    } catch (error) {
        console.error("Update Review By Vendor Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// --- 15. GET REVIEW BY ORDER ID (To check if user already reviewed a booking) ---
// GET /user/labs/review/by-order/:orderId
const getReviewByOrderId = async (req, res) => {
    try {
        const { orderId } = req.params; // Booking/Order MongoDB _id

        if (!mongoose.Types.ObjectId.isValid(orderId)) {
            return res.status(400).json({ success: false, message: "Invalid order/booking ID format." });
        }

        // Search strictly for the logged-in user's review for this specific order
        const review = await Review.findOne({ 
            orderId: new mongoose.Types.ObjectId(orderId), 
            userId: req.user.id 
        }).lean();

        if (!review) {
            // Case A: Agar user ne is booking par koi review nahi diya hai
            return res.json({
                success: true,
                hasReviewed: false,
                message: "No review has been submitted for this order yet.",
                data: null
            });
        }

        // Case B: Agar review pehle se database me exist karta hai
        res.json({
            success: true,
            hasReviewed: true,
            message: "Review found for this order.",
            data: review
        });

    } catch (error) {
        console.error("Get Review By Order Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// NAYA: Kisi specific Master Test ko kaun-kaun si Labs provide kar rahi hain?
const getLabsByMasterTest = async (req, res) => {
    try {
        const { masterTestId } = req.params;
        // Un saari Labs ko dhundo jinhone ye test list kiya hai
        const labsOfferingTest = await LabTest.find({ masterTestId, isActive: true })
            .populate('labId', 'name profileImage rating totalReviews address city')
            .sort({ discountPrice: 1 }); // Sasta wala pehle

        res.json({ success: true, data: labsOfferingTest });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// NAYA: Kisi specific Master Package ko kaun-kaun si Labs provide kar rahi hain?
const getLabsByMasterPackage = async (req, res) => {
    try {
        const { masterPackageId } = req.params;
        let query = { isActive: true };

        // Check if ID or Name
        if (mongoose.Types.ObjectId.isValid(masterPackageId)) {
            query.masterPackageId = masterPackageId;
        } else {
            // Agar Name hai tohpackageName se dhundo
            query.packageName = masterPackageId; 
        }

        const labsOfferingPackage = await LabPackage.find(query)
            .populate('labId', 'name profileImage rating totalReviews address city')
            .sort({ offerPrice: 1 });

        res.json({ success: true, data: labsOfferingPackage });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// NEW: Get Master Test Details for User
const getMasterTestDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { lat, lng } = req.body; // Location from Flutter

        // 1. Fetch Master Test Info
        const masterData = await MasterLabTest.findById(id).lean();
        if (!masterData) return res.status(404).json({ success: false, message: "Test not found" });

        // 2. KM Limit Config (Matches getLabs)
        const limitConfig = await VendorKMLimit.findOne({ vendorType: 'Lab', isActive: true });
        const maxRadius = limitConfig ? limitConfig.kmLimit : 100;

        // 3. Fetch Labs offering this test
        const labsOffering = await LabTest.find({ masterTestId: id, isActive: true })
            .populate('labId', 'name profileImage rating totalReviews location city state address isHomeCollectionAvailable isRapidServiceAvailable isActive profileStatus')
            .lean();

        const availableInLabs = [];

        for (let item of labsOffering) {
            // Sirf Approved aur Active Labs dikhayein
            if (item.labId?.profileStatus !== 'Approved' || !item.labId?.isActive) continue;

            let distance = null;
            if (lat && lng && item.labId?.location?.lat) {
                distance = await getDistance(lat, lng, item.labId.location.lat, item.labId.location.lng);
            }

            // --- RADIUS LOGIC (Matches getLabs) ---
            // Agar Lat/Lng diya hai toh Radius check hoga, warna Broad Search (All Labs)
            const isBroadSearch = !lat || !lng;

            if (isBroadSearch || distance <= maxRadius) {
                availableInLabs.push({
                    labId: item.labId?._id,
                    name: item.labId?.name,
                    image: item.labId?.profileImage,
                    rating: item.labId?.rating,
                    totalReviews: item.labId?.totalReviews,
                    address: `${item.labId?.city}, ${item.labId?.state}`,
                    distance: distance ? distance.toFixed(1) : "N/A",
                    discountPrice: item.discountPrice,
                    amount: item.amount,
                    discount: item.amount > 0 ? Math.round(((item.amount - item.discountPrice) / item.amount) * 100) : 0,
                    isHomeCollection: item.labId?.isHomeCollectionAvailable,
                    isRapid: item.labId?.isRapidServiceAvailable,
                    labTestId: item._id 
                });
            }
        }

        // Sorting: Nearest First
        availableInLabs.sort((a, b) => {
            if (a.distance === "N/A") return 1;
            if (b.distance === "N/A") return -1;
            return parseFloat(a.distance) - parseFloat(b.distance);
        });

        res.json({
            success: true,
            radiusApplied: lat ? `${maxRadius} km` : "No GPS (Broad Search)",
            data: { testDetails: masterData, availableInLabs: availableInLabs }
        });

    } catch (error) { res.status(500).json({ message: error.message }); }
};

// 2. POST /user/labs/master-package/:id
const getMasterPackageDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const { lat, lng } = req.body;

        // 🚨 Validate if ObjectId format is correct to prevent server crashes
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid ID format." });
        }

        const targetId = new mongoose.Types.ObjectId(id);
        let masterData = null;
        let queryCriteria = {};

        // 🚨 STEP 1: Pehle check karein kya yeh ID listed custom/standard "LabPackage" ki hai?
        const labPkg = await LabPackage.findById(targetId)
            .populate({ path: 'tests', model: 'MasterLabTest', select: 'testName parameters' })
            .populate('masterPackageId')
            .lean();

        if (labPkg) {
            // CASE A: User clicked on a listed package from a specific Lab profile [cite: labPackageSchema]
            if (labPkg.isCustom) {
                // Custom package has no masterPackageId, so map LabPackage fields to standard MasterLabPackage structure [cite: labPackageSchema]
                masterData = {
                    _id: labPkg._id,
                    packageName: labPkg.packageName,
                    shortDescription: labPkg.shortDescription || "",
                    longDescription: labPkg.longDescription || "",
                    mainCategory: labPkg.mainCategory || "Pathology",
                    category: labPkg.category || "",
                    tests: labPkg.tests || [],
                    sampleTypes: labPkg.sampleTypes || labPkg.sampleType || [],
                    reportTime: labPkg.reportTime || "24 Hours",
                    isFastingRequired: labPkg.isFastingRequired || false,
                    fastingDuration: labPkg.fastingDuration || "",
                    preparations: labPkg.preparations || [],
                    detailedDescription: labPkg.detailedDescription || [],
                    faqs: labPkg.faqs || [],
                    gender: labPkg.gender || "Both",
                    ageGroup: labPkg.ageGroup || "All",
                    tags: labPkg.tags || [],
                    lifestyleTags: labPkg.lifestyleTags || [],
                    packageImage: labPkg.packageImage || null,
                    standardMRP: labPkg.mrp,
                    isCustom: true // 👈 Dynamic flag
                };
                
                // Since this is custom to one lab, search criteria is only for this specific package [cite: saveLabPackage]
                queryCriteria = { _id: labPkg._id };
            } else {
                // If Standard Template Package listed by lab, load the original master catalog document
                const masterPkgId = labPkg.masterPackageId?._id || labPkg.masterPackageId;
                masterData = await MasterLabPackage.findById(masterPkgId).populate('tests', 'testName parameters').lean();
                if (!masterData) {
                    return res.status(404).json({ success: false, message: "Master template of this listed package not found." });
                }
                queryCriteria = {
                    $or: [
                        { masterPackageId: masterPkgId },
                        { packageName: masterData.packageName }
                    ]
                };
            }
        } else {
            // CASE B: User clicked on a Global Standard Catalog package directly (ID belongs to MasterLabPackage) [cite: getMasterPackageDetails]
            masterData = await MasterLabPackage.findById(targetId).populate('tests', 'testName parameters').lean();
            if (!masterData) {
                return res.status(404).json({ success: false, message: "Master Package not found" }); // Mapped exactly to original error message [cite: getMasterPackageDetails]
            }
            queryCriteria = {
                $or: [
                    { masterPackageId: targetId },
                    { packageName: masterData.packageName }
                ]
            };
        }

        // 2. Fetch KM Limit
        const limitConfig = await VendorKMLimit.findOne({ vendorType: 'Lab', isActive: true });
        const maxRadius = limitConfig ? limitConfig.kmLimit : 100;

        // 3. Find all active labs offering this package (custom or standard)
        const labsPackages = await LabPackage.find({
            ...queryCriteria,
            isActive: true 
        })
        .populate({
            path: 'labId',
            match: { profileStatus: 'Approved', isActive: true }
        })
        .lean();

        const availableInLabs = [];

        for (let item of labsPackages) {
            if (!item.labId) continue;

            let distance = null;
            if (lat && lng && item.labId.location?.lat) {
                distance = await getDistance(
                    parseFloat(lat), 
                    parseFloat(lng), 
                    parseFloat(item.labId.location.lat), 
                    parseFloat(item.labId.location.lng)
                );
            }

            const isBroadSearch = !lat || !lng;
            if (isBroadSearch || (distance !== null && distance <= maxRadius)) {
                availableInLabs.push({
                    labId: item.labId._id,
                    name: item.labId.name,
                    image: item.labId.profileImage,
                    rating: item.labId.rating,
                    totalReviews: item.labId.totalReviews,
                    address: `${item.labId.city}, ${item.labId.state}`,
                    distance: distance !== null ? distance.toFixed(1) : "N/A",
                    offerPrice: item.offerPrice,
                    mrp: item.mrp,
                    discount: item.mrp > 0 ? Math.round(((item.mrp - item.offerPrice) / item.mrp) * 100) : 0,
                    isHomeCollection: item.labId.isHomeCollectionAvailable,
                    isRapid: item.labId.isRapidServiceAvailable,
                    labPackageId: item._id // 👈 Returns Listed ID for correct checkout selections
                });
            }
        }

        // Remove duplicates safely
        const uniqueLabs = [];
        const seenLabIds = new Set();
        for (let lab of availableInLabs) {
            if (!seenLabIds.has(lab.labId.toString())) {
                seenLabIds.add(lab.labId.toString());
                uniqueLabs.push(lab);
            }
        }

        uniqueLabs.sort((a, b) => (a.distance === "N/A" ? 1 : parseFloat(a.distance) - parseFloat(b.distance)));

        res.json({
            success: true,
            count: uniqueLabs.length,
            data: { 
                packageDetails: masterData, 
                availableInLabs: uniqueLabs 
            }
        });

    } catch (error) { 
        console.error("getMasterPackageDetails Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// --- NEW: GET PREPARATION GUIDE (Figma: Okay, I understand modal) ---
const getPreparationGuide = async (req, res) => {
    try {
        const { itemId, type } = req.query; // type: 'LabTest' or 'LabPackage'
        let data;
        if (type === 'LabTest') {
            data = await LabTest.findById(itemId).select('testName precaution');
        } else {
            data = await LabPackage.findById(itemId).select('packageName precaution');
        }
        res.json({ success: true, data });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// --- NEW: PERSONALIZE PACKAGE SUGGESTION (Figma: Step 1, 2, 3 flow) ---
// POST /user/labs/suggest-package
const suggestPersonalizedPackage = async (req, res) => {
    try {
        const { ageGroup, gender, symptoms, lifestyle } = req.body;
        // AgeGroup: 'Below 30', '30-55', 'Above 55'
        // Logic: Master Packages mein se filter karega jo best match ho
        
        let query = { isActive: true };
        if (gender) query.gender = { $in: [gender, 'Both'] };
        if (ageGroup) query.ageGroup = ageGroup;

        // Simple match logic (Industry standard is to match tags)
        const packages = await MasterLabPackage.find(query)
            .limit(3)
            .populate('tests');

        res.json({ 
            success: true, 
            message: "Based on your inputs, we suggest these packages", 
            data: packages 
        });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// not in use yet
const getTestSuggestions = async (req, res) => {
    try {
        const { query } = req.body;
        if (!query || query.length < 2) return res.json({ success: true, data: [] });

        // 1. Saare active tests fetch karein
        const allTests = await MasterLabTest.find({ isActive: true }).select('testName').lean();

        // 2. Fuse configuration
        const fuse = new Fuse(allTests, {
            keys: ['testName'],
            threshold: 0.4, 
            includeScore: true
        });

        // 3. Logic: Query ko comma (,) ya space ( ) se split karein
        // e.g. "Sugar, Thyroid" -> ["Sugar", "Thyroid"]
        const keywords = query.split(/[, ]+/).filter(k => k.trim().length > 2);

        let finalResults = [];

        if (keywords.length > 1) {
            // Har keyword ke liye alag se dhoondein
            keywords.forEach(word => {
                const matches = fuse.search(word).map(r => r.item);
                finalResults.push(...matches);
            });

            // 4. Duplicate Results Hatayein (Unique IDs only)
            const uniqueIds = new Set();
            finalResults = finalResults.filter(item => {
                const idStr = item._id.toString();
                if (!uniqueIds.has(idStr)) {
                    uniqueIds.add(idStr);
                    return true;
                }
                return false;
            });
        } else {
            // Agar single word hai toh normal search
            finalResults = fuse.search(query).map(r => r.item);
        }

        // Top 15 suggestions bhejein
        res.json({ 
            success: true, 
            count: finalResults.length, 
            data: finalResults.slice(0, 15) 
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// not in use yet
const getWomenSpecialTests = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const skip = (page - 1) * limit;

        // --- Strictly Women-Specific Filter ---
        const womenOnlyFilter = {
            isActive: true,
            $or: [
                // 1. Specific Female Health Tests
                { testName: { $regex: /Pap Smear|Mammography|FSH Test|LH Test|Prolactin/i } },
                
                // 2. Female Organ Imaging
                { 
                    $and: [
                        { testName: { $regex: /Ultrasound Pelvis/i } },
                        { category: "Reproductive" } 
                    ]
                }
            ]
        };

        const aggregate = MasterLabTest.aggregate([
            { $match: womenOnlyFilter },
            {
                $lookup: {
                    from: "labtests",
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: { $min: "$vendorList.discountPrice" }
                }
            },
            { $sort: { testName: 1 } },
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.json({
            success: true,
            total,
            currentPage: page,
            data: result[0].data
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /user/labs/women/categories
const getWomenCategories = async (req, res) => {
    try {
        // 1. Master tests se unique category names nikalen
        const womenCats = await MasterLabTest.distinct("category", {
            testName: { $regex: /Pap Smear|Mammography|FSH Test|LH Test|Prolactin|Ultrasound Pelvis/i },
            isActive: true
        });

        // 2. Database se images uthayen
        const dbCategories = await LabCategory.find({ name: { $in: womenCats } });

        // 3. Logic: Agar DB mein image hai toh 'public/' hatao, nahi toh fallback asset dikhao
        const finalData = womenCats.map(catName => {
            const dbMatch = dbCategories.find(dbCat => dbCat.name === catName);
            
            let imagePath;
            if (dbMatch && dbMatch.image) {
                // 'public/' ko string se remove karein
                imagePath = dbMatch.image.replace(/^public[\\/]/, ''); 
            } else {
                // Fallback asset path
                imagePath = `assets/images/women_${catName.toLowerCase().replace(" ", "_")}.png`;
            }

            return {
                name: catName,
                image: imagePath
            };
        });

        res.json({ success: true, data: finalData });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// GET /user/labs/women/tests-by-category?category=Hormonal
const getWomenTestsByCategory = async (req, res) => {
    try {
        const { category } = req.query; 
        
        const filter = {
            category: category,
            isActive: true,
            // Strictly Women-Only tests filter
            testName: { $regex: /Pap Smear|Mammography|FSH Test|LH Test|Prolactin|Ultrasound Pelvis/i }
        };

        // Simple find ya aggregate use kar sakte hain kyunki lookup nahi chahiye
        const result = await MasterLabTest.find(filter).sort({ testName: 1 });

        res.json({ 
            success: true, 
            count: result.length, 
            data: result 
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};






// ----------------------------------------------------------------
// -------------- AI Scan Prescription -----------------------------
// -----------------------------------------------------------------

// =========================================================================
// 🚀 AI PRESCRIPTION IMAGE EXTRACTOR FOR LAB TESTS
// =========================================================================
const extractLabDataWithGemini = async (filePath) => {
    const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = ext === ".png" ? "image/png" : "image/jpeg";

    const imageData = {
        inlineData: {
            data: Buffer.from(fs.readFileSync(filePath)).toString("base64"),
            mimeType: mimeType,
        },
    };

    const prompt = `Act as a professional medical lab technician or diagnostic expert. Extract data in STRICT JSON format: {"doctorName": "string", "date": "string", "tests": [{"name": "string"}]}`;

    const result = await model.generateContent([prompt, imageData]);
    const response = await result.response;
    const text = response.text();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("AI did not return valid JSON.");
    return JSON.parse(jsonMatch[0]);
};

// 🚨 NEW: SCAN LAB PRESCRIPTION & MATCH WITH MASTER DATA
const scanLabPrescription = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: "Please upload an image" });

        let aiData;
        
        // CHECK ENVIRONMENT
        if (process.env.NODE_ENV === 'production') {
            console.log("Using REAL AI Logic for Lab Prescription...");
            aiData = await extractLabDataWithGemini(req.file.path);
        } else {
            console.log("Using DEVELOPMENT MOCK Logic for Lab Prescription...");
            // Mock Response for CBC & HbA1c
            aiData = {
                doctorName: "Dr. Rajesh Sharma (Mock)",
                date: moment().format('DD-MM-YYYY'),
                tests: [
                    { name: "CBC" },
                    { name: "HbA1c" }
                ]
            };
        }

        const finalDetectedTests = [];

        // DATABASE MATCHING LOGIC (Matching with Master Tests & Packages)
        if (aiData.tests && aiData.tests.length > 0) {
            for (let testItem of aiData.tests) {
                // 1. Try to find a match in MasterLabTest
                const dbMatch = await MasterLabTest.findOne({
                    testName: { $regex: testItem.name.split(" ")[0], $options: 'i' }
                }).select('testName testCode mainCategory category standardMRP pretestPreparation').lean();

                if (dbMatch) {
                    finalDetectedTests.push({
                        masterId: dbMatch._id,
                        name: dbMatch.testName,
                        testCode: dbMatch.testCode,
                        mainCategory: dbMatch.mainCategory,
                        category: dbMatch.category,
                        standardMRP: dbMatch.standardMRP,
                        pretestPreparation: dbMatch.pretestPreparation,
                        productType: 'LabTest' // To help cart/checkout identify the item
                    });
                } else {
                    // 2. If no test found, try to match in MasterLabPackage
                    const pkgMatch = await MasterLabPackage.findOne({
                        packageName: { $regex: testItem.name.split(" ")[0], $options: 'i' }
                    }).select('packageName mainCategory category standardMRP preparations').lean();

                    if (pkgMatch) {
                        finalDetectedTests.push({
                            masterId: pkgMatch._id,
                            name: pkgMatch.packageName,
                            mainCategory: pkgMatch.mainCategory,
                            category: pkgMatch.category,
                            standardMRP: pkgMatch.standardMRP,
                            pretestPreparation: pkgMatch.preparations?.join(", ") || "",
                            productType: 'LabPackage'
                        });
                    }
                }
            }
        }

        res.json({
            success: true,
            message: process.env.NODE_ENV === 'production' ? "AI Scan Complete" : "Dev Mock Scan Complete",
            data: {
                doctorName: aiData.doctorName,
                prescriptionDate: aiData.date,
                prescriptionFile: req.file.path,
                detectedTests: finalDetectedTests
            }
        });

    } catch (error) {
        console.error("Scan Lab API Error:", error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};


const searchMasterTestsForPrescription = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const { query } = req.query;

        let matchQuery = { isActive: true };

        // Apply regex search on testName if query is provided and meets the character threshold
        if (query && query.trim().length >= 2) {
            matchQuery.testName = new RegExp(query.trim(), 'i');
        }

        // Fetch counts and paginated documents in parallel for optimization
        const [tests, total] = await Promise.all([
            MasterLabTest.find(matchQuery)
                .select('_id testName mainCategory category standardMRP sampleType')
                .sort({ testName: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            MasterLabTest.countDocuments(matchQuery)
        ]);

        // Map results to the clean model format expected by the frontend
        const formattedResults = tests.map(t => ({
            id: t._id,
            name: t.testName,
            mainCategory: t.mainCategory,
            category: t.category,
            price: t.standardMRP || 0,
            type: 'LabTest',
            sampleType: t.sampleType || "N/A"
        }));

        res.json({
            success: true,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            limit,
            data: formattedResults
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Create Lab Prescription Request (Validates Slot Availability, Normalizes collectionType & Selected Tests)
// @route   POST /user/labs/prescription-request
// @access  Private (User)
const createLabPrescriptionRequest = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        let {
            labId,
            collectionType,
            appointmentDate,
            appointmentTime,
            patients,
            address
        } = req.body;

        // Accept all possible keys from Frontend / Postman
        let rawRequestedTests =
            req.body.requestedTests ??
            req.body.tests ??
            req.body.selectedTests ??
            req.body.detectedTests ??
            [];

        const safeJsonParse = (val, fallback) => {
            if (val === undefined || val === null || val === '') return fallback;
            if (typeof val !== 'string') return val;
            let parsed = val.trim();
            try {
                parsed = JSON.parse(parsed);
                if (typeof parsed === 'string') {
                    parsed = JSON.parse(parsed);
                }
                return parsed;
            } catch (e) {
                return fallback;
            }
        };

        patients = safeJsonParse(patients, []);
        address = safeJsonParse(address, {});
        rawRequestedTests = safeJsonParse(rawRequestedTests, rawRequestedTests);

        if (rawRequestedTests && !Array.isArray(rawRequestedTests) && typeof rawRequestedTests === 'object') {
            rawRequestedTests = [rawRequestedTests];
        }
        if (typeof rawRequestedTests === 'string') {
            rawRequestedTests = rawRequestedTests
                .split(',')
                .map(s => s.trim())
                .filter(Boolean)
                .map(name => ({ name, productType: 'Manual' }));
        }

        // 1. Basic Validation
        if (!labId || !collectionType || !appointmentDate || !appointmentTime) {
            return res.status(400).json({
                success: false,
                message: "labId, collectionType, appointmentDate, and appointmentTime are required fields."
            });
        }

        // 🚨 FIX: Normalize collectionType ("Lab Visit" / "Walk-In" / "homeCollection" -> valid Enum)
        const rawCT = String(collectionType).trim().toLowerCase().replace(/[_-]+/g, ' ');
        if (['home collection', 'homecollection', 'home'].includes(rawCT)) {
            collectionType = 'Home Collection';
        } else if (['visit lab', 'lab visit', 'visitlab', 'labvisit', 'walk in', 'walkin', 'clinic visit', 'clinicvisit'].includes(rawCT)) {
            collectionType = 'Visit Lab';
        } else {
            return res.status(400).json({
                success: false,
                message: `Invalid collectionType '${collectionType}'. Allowed values: 'Home Collection' or 'Visit Lab'.`
            });
        }

        if (!mongoose.isValidObjectId(labId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid labId format."
            });
        }

        // 2. Flexible File & Path Finder
        const uploadedFile = req.file || (req.files && req.files.length > 0 ? req.files[0] : null);
        const existingImagePath = req.body.prescriptionImage || req.body.prescriptionFile;

        if (!uploadedFile && (!existingImagePath || String(existingImagePath).trim() === "")) {
            return res.status(400).json({
                success: false,
                message: "Prescription image file or image URL path is required."
            });
        }

        const uploadedImage = uploadedFile
            ? `/uploads/prescriptions/${uploadedFile.filename}`
            : existingImagePath;

        // 3. Smart Address Resolver
        const currentUser = await User.findById(userId).lean();
        let formattedAddress = {};

        if (typeof address === 'string' && mongoose.isValidObjectId(address)) {
            const matchedAddr = (currentUser?.userAddress || []).find(a => String(a._id) === String(address));
            if (matchedAddr) {
                formattedAddress = {
                    name: matchedAddr.name || currentUser?.name || "Patient",
                    phone: matchedAddr.phone || currentUser?.phone || "",
                    houseNo: matchedAddr.houseNo || "",
                    sector: matchedAddr.sector || "",
                    landmark: matchedAddr.landmark || "",
                    city: matchedAddr.city || "",
                    state: matchedAddr.state || "",
                    pincode: matchedAddr.pincode || "",
                    addressType: matchedAddr.addressType || "Home"
                };
            }
        } else if (address && typeof address === 'object') {
            formattedAddress = {
                name: address.name || currentUser?.name || "Patient",
                phone: address.phone || currentUser?.phone || "",
                houseNo: address.houseNo || "",
                sector: address.sector || "",
                landmark: address.landmark || "",
                city: address.city || "",
                state: address.state || "",
                pincode: address.pincode || "",
                addressType: address.addressType || "Home"
            };
        }

        // 4. Smart Patients Resolver
        let formattedPatients = [];
        if (Array.isArray(patients) && patients.length > 0) {
            for (let p of patients) {
                if (typeof p === 'string') {
                    if (p.toLowerCase() === 'self') {
                        formattedPatients.push({
                            patientId: "Self",
                            name: currentUser?.name || "Patient",
                            age: Number(currentUser?.age) || 25,
                            gender: currentUser?.gender
                                ? (currentUser.gender.charAt(0).toUpperCase() + currentUser.gender.slice(1).toLowerCase())
                                : "Other",
                            relation: "Self"
                        });
                    } else {
                        const member = (currentUser?.familyMember || []).find(m => String(m._id) === String(p));
                        if (member) {
                            formattedPatients.push({
                                patientId: String(member._id),
                                name: member.memberName,
                                age: Number(member.age) || 20,
                                gender: ['Male', 'Female', 'Other'].includes(member.gender) ? member.gender : "Other",
                                relation: member.relation || "Family"
                            });
                        }
                    }
                } else if (p && typeof p === 'object') {
                    let g = "Other";
                    if (p.gender) {
                        const rawG = String(p.gender).trim().toLowerCase();
                        if (rawG === 'male' || rawG === 'm') g = "Male";
                        else if (rawG === 'female' || rawG === 'f') g = "Female";
                    }

                    formattedPatients.push({
                        patientId: p.patientId ? String(p.patientId) : "Self",
                        name: p.name || currentUser?.name || "Patient",
                        age: Number(p.age) || 25,
                        gender: g,
                        relation: p.relation || "Self"
                    });
                }
            }
        }

        if (formattedPatients.length === 0) {
            formattedPatients = [{
                patientId: "Self",
                name: currentUser?.name || "Patient",
                age: Number(currentUser?.age) || 25,
                gender: "Other",
                relation: "Self"
            }];
        }

        // 5. Normalize RequestedTests
        let formattedTests = [];
        if (Array.isArray(rawRequestedTests) && rawRequestedTests.length > 0) {
            for (const rawItem of rawRequestedTests) {
                if (!rawItem) continue;

                if (typeof rawItem === 'string') {
                    if (mongoose.isValidObjectId(rawItem)) {
                        const masterT = await MasterLabTest.findById(rawItem).select('testName standardMRP').lean();
                        if (masterT) {
                            const labT = await LabTest.findOne({ labId, masterTestId: masterT._id, isActive: true }).select('discountPrice amount').lean();
                            formattedTests.push({
                                name: masterT.testName,
                                price: Number(labT?.discountPrice ?? labT?.amount ?? masterT.standardMRP ?? 0),
                                masterId: masterT._id,
                                productType: 'LabTest'
                            });
                            continue;
                        }
                        const masterP = await MasterLabPackage.findById(rawItem).select('packageName standardMRP').lean();
                        if (masterP) {
                            const labP = await LabPackage.findOne({ labId, masterPackageId: masterP._id, isActive: true }).select('offerPrice mrp').lean();
                            formattedTests.push({
                                name: masterP.packageName,
                                price: Number(labP?.offerPrice ?? labP?.mrp ?? masterP.standardMRP ?? 0),
                                masterId: masterP._id,
                                productType: 'LabPackage'
                            });
                            continue;
                        }
                    } else {
                        formattedTests.push({
                            name: rawItem.trim(),
                            price: 0,
                            masterId: null,
                            productType: 'Manual'
                        });
                    }
                    continue;
                }

                const candidateId = rawItem.masterId || rawItem.id || rawItem._id || rawItem.testId || rawItem.packageId || null;
                let validMasterId = mongoose.isValidObjectId(candidateId) ? new mongoose.Types.ObjectId(candidateId) : null;

                let rawType = rawItem.productType || rawItem.type || rawItem.itemType || '';
                if (!rawType && rawItem.packageId) rawType = 'LabPackage';
                if (!rawType && rawItem.testId) rawType = 'LabTest';
                let pType = ['LabTest', 'LabPackage', 'Manual'].includes(rawType) ? rawType : (validMasterId ? 'LabTest' : 'Manual');

                let resolvedName = String(rawItem.name || rawItem.testName || rawItem.packageName || "").trim();
                let resolvedPrice = Number(
                    rawItem.price ??
                    rawItem.discountPrice ??
                    rawItem.offerPrice ??
                    rawItem.standardMRP ??
                    rawItem.amount ??
                    rawItem.mrp ??
                    0
                );

                if (validMasterId) {
                    if (pType === 'LabPackage') {
                        let labPkg = await LabPackage.findOne({
                            labId,
                            $or: [{ _id: validMasterId }, { masterPackageId: validMasterId }],
                            isActive: true
                        }).select('packageName offerPrice mrp masterPackageId').lean();

                        const masterPkg = await MasterLabPackage.findById(labPkg?.masterPackageId || validMasterId)
                            .select('packageName standardMRP')
                            .lean();

                        if (masterPkg) validMasterId = masterPkg._id;
                        if (!resolvedName) resolvedName = labPkg?.packageName || masterPkg?.packageName || "Diagnostic Package";
                        if (!resolvedPrice || resolvedPrice <= 0) {
                            resolvedPrice = Number(labPkg?.offerPrice ?? labPkg?.mrp ?? masterPkg?.standardMRP ?? 0);
                        }
                    } else {
                        let labTest = await LabTest.findOne({
                            labId,
                            $or: [{ _id: validMasterId }, { masterTestId: validMasterId }],
                            isActive: true
                        }).select('testName discountPrice amount masterTestId').lean();

                        const masterTest = await MasterLabTest.findById(labTest?.masterTestId || validMasterId)
                            .select('testName standardMRP')
                            .lean();

                        if (masterTest) {
                            validMasterId = masterTest._id;
                            pType = 'LabTest';
                        } else if (!labTest) {
                            const fallbackPkg = await MasterLabPackage.findById(validMasterId).select('packageName standardMRP').lean();
                            if (fallbackPkg) {
                                pType = 'LabPackage';
                                if (!resolvedName) resolvedName = fallbackPkg.packageName;
                                if (!resolvedPrice || resolvedPrice <= 0) resolvedPrice = Number(fallbackPkg.standardMRP || 0);
                            }
                        }

                        if (!resolvedName) resolvedName = labTest?.testName || masterTest?.testName || "Diagnostic Test";
                        if (!resolvedPrice || resolvedPrice <= 0) {
                            resolvedPrice = Number(labTest?.discountPrice ?? labTest?.amount ?? masterTest?.standardMRP ?? 0);
                        }
                    }
                }

                if (!resolvedName) resolvedName = "Diagnostic Test";

                formattedTests.push({
                    name: resolvedName,
                    price: isNaN(resolvedPrice) ? 0 : resolvedPrice,
                    masterId: validMasterId,
                    productType: pType
                });
            }
        }

        // 6. Slot Availability Check
        const config = await Availability.findOne({ vendorId: labId, vendorType: 'Lab' }).lean();
        if (config && config.maxClientsPerSlot > 0) {
            const startOfDay = moment(appointmentDate).startOf('day').toDate();
            const endOfDay = moment(appointmentDate).endOf('day').toDate();

            const [bookedCount, prescriptionHoldCount] = await Promise.all([
                LabBooking.countDocuments({
                    labId,
                    appointmentDate: { $gte: startOfDay, $lte: endOfDay },
                    appointmentTime: String(appointmentTime).trim(),
                    status: { $nin: ['Cancelled', 'No-Show'] }
                }),
                LabPrescriptionRequest.countDocuments({
                    labId,
                    appointmentDate: { $gte: startOfDay, $lte: endOfDay },
                    appointmentTime: String(appointmentTime).trim(),
                    status: { $in: ['Pending Review', 'Reviewing', 'Bill Generated', 'Pending Payment'] }
                })
            ]);

            if ((bookedCount + prescriptionHoldCount) >= config.maxClientsPerSlot) {
                return res.status(400).json({
                    success: false,
                    errorType: "SLOT_ALREADY_BOOKED",
                    message: `The selected time slot (${appointmentTime}) on ${appointmentDate} is already booked. Please choose another slot.`
                });
            }
        }

        // 7. Generate Request ID & Save Document
        const requestId = `HK-LREQ-${Date.now().toString().slice(-6)}${Math.floor(10 + Math.random() * 90)}`;

        const newRequest = await LabPrescriptionRequest.create({
            requestId,
            userId,
            labId,
            prescriptionImage: uploadedImage,
            collectionType,
            appointmentDate: new Date(appointmentDate),
            appointmentTime: String(appointmentTime).trim(),
            patients: formattedPatients,
            address: formattedAddress,
            requestedTests: formattedTests,
            status: 'Pending Review'
        });

        // 8. Push Notification to Lab
        try {
            await sendPushNotification(
                labId,
                'lab',
                "New Prescription Inquiry! 🔬",
                `New diagnostic prescription inquiry #${requestId} received (${formattedTests.length} test(s) selected) for ${appointmentTime}.`,
                { requestId: newRequest.requestId, type: 'new_lab_prescription_request' }
            );
        } catch (e) {}

        res.status(201).json({
            success: true,
            message: `Prescription request created and slot (${appointmentTime}) locked for review!`,
            requestId: newRequest.requestId,
            requestedTestsCount: formattedTests.length,
            data: newRequest
        });

    } catch (error) {
        console.error("Create Lab Prescription Request Error:", error);
        const statusCode = (error.name === 'ValidationError' || error.name === 'CastError') ? 400 : 500;
        res.status(statusCode).json({ success: false, message: error.message });
    }
};
// @desc    Cancel Lab Prescription Request by User (Instantly frees the held time slot)
// @route   PATCH /user/labs/prescription-request/cancel/:requestId
// @access  Private (User)
const cancelLabPrescriptionRequest = async (req, res) => {
    try {
        const { requestId } = req.params;
        const { reason } = req.body;
        const userId = req.user.id;

        const request = await LabPrescriptionRequest.findOne({ requestId, userId });
        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found." });
        }

        if (request.status === 'Paid') {
            return res.status(400).json({ 
                success: false, 
                message: "Cannot cancel. This prescription has already been paid and converted into a confirmed lab booking." 
            });
        }

        if (request.status === 'Cancelled' || request.status === 'Rejected') {
            return res.status(400).json({ 
                success: false, 
                message: `Request is already in '${request.status}' state.` 
            });
        }

        request.status = 'Cancelled';
        request.rejectReason = reason || "Cancelled by user before payment";
        await request.save();

        // Notify Lab that hold was released
        try {
            await sendPushNotification(
                request.labId,
                'lab',
                "Prescription Inquiry Cancelled",
                `Prescription #${request.requestId} was cancelled by user. Slot (${request.appointmentTime}) is now free.`,
                { requestId: request.requestId, type: 'prescription_request_cancelled' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Prescription request cancelled successfully. Time slot has been freed.",
            data: request
        });

    } catch (error) {
        console.error("Cancel Lab Prescription Request Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// =========================================================================
// 2. GET USER'S LAB PRESCRIPTION REQUESTS (100% Synced with Details & Bookings)
// @route   GET /user/labs/prescription-request/list
// @access  Private (User)
// =========================================================================
const getUserLabPrescriptionRequests = async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.max(1, parseInt(req.query.limit) || 20);
        const skip = (page - 1) * limit;
        const { status } = req.query;

        const requestFilter = { userId };
        if (status && status !== 'All') {
            requestFilter.status = status;
        }

        // 1. Fetch ALL Prescription Requests & Prescription-Based Bookings in parallel
        const [requests, rxBookings] = await Promise.all([
            LabPrescriptionRequest.find(requestFilter)
                .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
                .sort({ createdAt: -1 })
                .lean(),
            LabBooking.find({
                userId,
                $or: [
                    { bookingType: 'Prescription-Based' },
                    { prescriptionId: { $ne: null } }
                ]
            })
                .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
                .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
                .populate('prescriptionId', 'prescriptionImages')
                .sort({ createdAt: -1 })
                .lean()
        ]);

        // 2. Batch-fetch Master & Lab Inventory Tests/Packages for enriching requestedTests
        const allMasterIds = [];
        const allLabIds = new Set();

        requests.forEach(r => {
            if (r.labId?._id || r.labId) allLabIds.add(String(r.labId?._id || r.labId));
            (r.requestedTests || []).forEach(rt => {
                if (rt.masterId && mongoose.isValidObjectId(rt.masterId)) {
                    allMasterIds.push(new mongoose.Types.ObjectId(rt.masterId));
                }
            });
        });

        const labObjIds = Array.from(allLabIds)
            .filter(id => mongoose.isValidObjectId(id))
            .map(id => new mongoose.Types.ObjectId(id));

        const [masterTests, masterPackages, labTests, labPackages] = await Promise.all([
            allMasterIds.length > 0
                ? MasterLabTest.find({ _id: { $in: allMasterIds } })
                    .select('testName testCode mainCategory category sampleType pretestPreparation standardMRP')
                    .lean()
                : [],
            allMasterIds.length > 0
                ? MasterLabPackage.find({ _id: { $in: allMasterIds } })
                    .select('packageName mainCategory category sampleTypes reportTime standardMRP')
                    .lean()
                : [],
            labObjIds.length > 0
                ? LabTest.find({ labId: { $in: labObjIds }, isActive: true })
                    .select('_id labId masterTestId testName mainCategory sampleType reportTime amount discountPercent discountPrice precaution')
                    .lean()
                : [],
            labObjIds.length > 0
                ? LabPackage.find({ labId: { $in: labObjIds }, isActive: true })
                    .select('_id labId masterPackageId packageName mainCategory sampleTypes reportTime mrp discountPercent offerPrice precaution')
                    .lean()
                : []
        ]);

        const masterTestMap = new Map(masterTests.map(t => [String(t._id), t]));
        const masterPkgMap = new Map(masterPackages.map(p => [String(p._id), p]));

        const matchedBookingIds = new Set();
        const isCodAvailable = await isCodEnabled('Lab', userId);

        // 3. Process every LabPrescriptionRequest with synced Booking & Billing info
        const enrichedRequests = requests.map(reqDoc => {
            const reqLabId = String(reqDoc.labId?._id || reqDoc.labId || '');
            let linkedBooking = null;

            // Priority 1: Direct bookingId reference on LabPrescriptionRequest
            if (reqDoc.bookingId) {
                linkedBooking = rxBookings.find(b => String(b._id) === String(reqDoc.bookingId)) || null;
            }

            // Priority 2: Match Paid / Pending Payment / Under Review bookings
            if (!linkedBooking) {
                linkedBooking = rxBookings.find(b => {
                    if (matchedBookingIds.has(String(b._id))) return false;
                    const bLabId = String(b.labId?._id || b.labId || '');
                    const sameLab = bLabId === reqLabId;
                    const sameTime = !reqDoc.appointmentTime || b.appointmentTime === reqDoc.appointmentTime;
                    const createdCloseOrAfter = new Date(b.createdAt).getTime() >= new Date(reqDoc.createdAt).getTime() - 60000;
                    return sameLab && sameTime && createdCloseOrAfter && (reqDoc.status === 'Paid' || reqDoc.status === 'Pending Payment' || b.bookingId?.startsWith('ORD-PR-'));
                });
            }

            // Priority 3: Relaxed fallback for Paid requests
            if (!linkedBooking && (reqDoc.status === 'Paid' || reqDoc.status === 'Pending Payment')) {
                linkedBooking = rxBookings.find(b => {
                    if (matchedBookingIds.has(String(b._id))) return false;
                    const bLabId = String(b.labId?._id || b.labId || '');
                    return bLabId === reqLabId && new Date(b.createdAt).getTime() >= new Date(reqDoc.createdAt).getTime() - 60000;
                });
            }

            if (linkedBooking) {
                matchedBookingIds.add(String(linkedBooking._id));
            }

            if (reqDoc.labId?.profileImage) {
                reqDoc.labId.profileImage = formatLabAssetPath(reqDoc.labId.profileImage);
            }

            // Enrich requestedTests for this lab
            const enrichedRequestedTests = (reqDoc.requestedTests || []).map(rt => {
                const mId = rt.masterId ? String(rt.masterId) : null;
                const lowerName = (rt.name || '').trim().toLowerCase();

                const masterTest = mId ? masterTestMap.get(mId) : null;
                const masterPkg = mId ? masterPkgMap.get(mId) : null;

                const labTest = labTests.find(lt =>
                    String(lt.labId) === reqLabId &&
                    ((mId && (String(lt.masterTestId) === mId || String(lt._id) === mId)) ||
                     (lt.testName && lt.testName.trim().toLowerCase() === lowerName))
                ) || null;

                const labPkg = labPackages.find(lp =>
                    String(lp.labId) === reqLabId &&
                    ((mId && (String(lp.masterPackageId) === mId || String(lp._id) === mId)) ||
                     (lp.packageName && lp.packageName.trim().toLowerCase() === lowerName))
                ) || null;

                const isPkg = rt.productType === 'LabPackage' || Boolean(masterPkg || labPkg);
                const labSellingPrice = isPkg
                    ? (labPkg?.offerPrice ?? labPkg?.mrp ?? null)
                    : (labTest?.discountPrice ?? labTest?.amount ?? null);

                const mrp = isPkg
                    ? (labPkg?.mrp ?? masterPkg?.standardMRP ?? rt.price ?? 0)
                    : (labTest?.amount ?? masterTest?.standardMRP ?? rt.price ?? 0);

                const effectivePrice = Number(
                    labSellingPrice !== null
                        ? labSellingPrice
                        : (rt.price && rt.price > 0 ? rt.price : mrp)
                );

                return {
                    _id: rt._id,
                    masterId: rt.masterId || null,
                    productType: rt.productType || (isPkg ? 'LabPackage' : 'Manual'),
                    name: rt.name || labTest?.testName || labPkg?.packageName || masterTest?.testName || masterPkg?.packageName || "Diagnostic Test",
                    price: effectivePrice,
                    mrp: Number(mrp) || 0,
                    labPrice: labSellingPrice !== null ? Number(labSellingPrice) : null,
                    inLabInventory: Boolean(labTest || labPkg),
                    labTestId: labTest?._id || null,
                    labPackageId: labPkg?._id || null,
                    testCode: masterTest?.testCode || null,
                    mainCategory: labTest?.mainCategory || labPkg?.mainCategory || masterTest?.mainCategory || masterPkg?.mainCategory || null,
                    category: masterTest?.category || masterPkg?.category || null,
                    sampleType: labTest?.sampleType || masterTest?.sampleType || (labPkg?.sampleTypes?.[0] || masterPkg?.sampleTypes?.[0]) || null,
                    reportTime: labTest?.reportTime || labPkg?.reportTime || masterPkg?.reportTime || null,
                    pretestPreparation: labTest?.precaution || labPkg?.precaution || masterTest?.pretestPreparation || null
                };
            });

            const bill = reqDoc.verifiedBill || {};
            const billedItems = Array.isArray(bill.items) ? bill.items : [];
            const isBillGenerated = ['Bill Generated', 'Pending Payment', 'Paid'].includes(reqDoc.status);
            const canPayNow = ['Bill Generated', 'Pending Payment'].includes(reqDoc.status);
            const isPaid = reqDoc.status === 'Paid';
            const canCancel = !['Paid', 'Rejected', 'Cancelled', 'Expired'].includes(reqDoc.status);

            const billingSummary = {
                isBillGenerated,
                canPayNow,
                isPaid,
                canCancel,
                isCodAvailable,
                itemsCount: billedItems.length,
                itemTotal: Number(bill.itemTotal || 0),
                taxableTotal: Number(bill.taxableTotal || 0),
                cgstTotal: Number(bill.cgstTotal || 0),
                sgstTotal: Number(bill.sgstTotal || 0),
                deliveryCharge: Number(bill.deliveryCharge || 0),
                totalAmount: Number(bill.totalAmount || 0),
                items: billedItems
            };

            const convertedBooking = linkedBooking
                ? {
                    _id: linkedBooking._id,
                    bookingId: linkedBooking.bookingId,
                    status: linkedBooking.status,
                    collectionType: linkedBooking.collectionType,
                    appointmentDate: linkedBooking.appointmentDate,
                    appointmentTime: linkedBooking.appointmentTime,
                    paymentMethod: linkedBooking.paymentMethod,
                    paymentStatus: linkedBooking.paymentStatus,
                    pickupOtp: linkedBooking.tracking?.otp || null,
                    phlebotomist: linkedBooking.phlebotomistId || null,
                    items: linkedBooking.items || { tests: [], packages: [] },
                    billSummary: linkedBooking.billSummary || {},
                    reportFile: linkedBooking.reportFile || null,
                    patientReports: linkedBooking.patientReports || [],
                    isAllReportsUploaded: linkedBooking.status === 'Completed',
                    hasAnyReport: (linkedBooking.patientReports && linkedBooking.patientReports.length > 0) || Boolean(linkedBooking.reportFile),
                    createdAt: linkedBooking.createdAt
                }
                : null;

            return {
                ...reqDoc,
                prescriptionImage: formatLabAssetPath(reqDoc.prescriptionImage),
                requestedTests: enrichedRequestedTests,
                requestedTestsCount: enrichedRequestedTests.length,
                tests: enrichedRequestedTests,
                displayStatus: convertedBooking ? convertedBooking.status : reqDoc.status,
                isBillGenerated,
                canPayNow,
                isPaid,
                bookingId: convertedBooking?.bookingId || reqDoc.bookingCode || null,
                bookingMongoId: convertedBooking?._id || reqDoc.bookingId || null,
                billingSummary,
                convertedBooking,
                reports: convertedBooking
                    ? {
                        hasAnyReport: convertedBooking.hasAnyReport,
                        isAllReportsUploaded: convertedBooking.isAllReportsUploaded,
                        reportFile: convertedBooking.reportFile,
                        patientReports: convertedBooking.patientReports
                    }
                    : {
                        hasAnyReport: false,
                        isAllReportsUploaded: false,
                        reportFile: null,
                        patientReports: []
                    }
            };
        });

        // 4. Include standalone Prescription-Based LabBookings (e.g. from /upload-prescription)
        const standaloneBookings = rxBookings
            .filter(b => !matchedBookingIds.has(String(b._id)))
            .filter(b => !status || status === 'All' || b.status === status)
            .map(b => {
                if (b.labId?.profileImage) {
                    b.labId.profileImage = formatLabAssetPath(b.labId.profileImage);
                }
                const firstImg = b.prescriptionId?.prescriptionImages?.[0] || null;
                const mappedTests = [
                    ...(b.items?.tests || []).map(t => ({
                        name: t.name,
                        price: Number(t.price || 0),
                        mrp: Number(t.price || 0),
                        productType: 'LabTest',
                        masterId: t.testId || null
                    })),
                    ...(b.items?.packages || []).map(p => ({
                        name: p.name,
                        price: Number(p.price || 0),
                        mrp: Number(p.price || 0),
                        productType: 'LabPackage',
                        masterId: p.packageId || null
                    }))
                ];

                const totalAmt = Number(b.billSummary?.totalAmount || 0);
                const isPaid = b.paymentStatus === 'Paid';
                const canPayNow = b.status === 'Tests Added' || (b.status === 'Pending' && !isPaid);
                const hasAnyReport = (b.patientReports && b.patientReports.length > 0) || Boolean(b.reportFile);

                return {
                    _id: b._id,
                    requestId: b.bookingId,
                    userId: b.userId,
                    labId: b.labId,
                    prescriptionImage: formatLabAssetPath(firstImg),
                    patients: b.patients || [],
                    requestedTests: mappedTests,
                    requestedTestsCount: mappedTests.length,
                    tests: mappedTests,
                    collectionType: b.collectionType,
                    appointmentDate: b.appointmentDate,
                    appointmentTime: b.appointmentTime,
                    address: b.address,
                    status: isPaid || b.status === 'Confirmed' ? 'Paid' : b.status,
                    displayStatus: b.status,
                    isBillGenerated: totalAmt > 0,
                    canPayNow,
                    isPaid,
                    bookingId: b.bookingId,
                    bookingMongoId: b._id,
                    billingSummary: {
                        isBillGenerated: totalAmt > 0,
                        canPayNow,
                        isPaid,
                        canCancel: !['Sample Collected', 'Sample on the way to lab', 'Sample Delivered to Lab', 'Testing', 'Report Generated', 'Completed', 'Cancelled'].includes(b.status),
                        isCodAvailable,
                        itemsCount: mappedTests.length,
                        itemTotal: Number(b.billSummary?.itemTotal || 0),
                        taxableTotal: 0,
                        cgstTotal: 0,
                        sgstTotal: 0,
                        deliveryCharge: Number(b.billSummary?.homeVisitCharge || 0),
                        totalAmount: totalAmt,
                        items: mappedTests.map(m => ({
                            name: m.name,
                            pricePerUnit: m.price,
                            quantity: 1,
                            totalPrice: m.price
                        }))
                    },
                    convertedBooking: {
                        _id: b._id,
                        bookingId: b.bookingId,
                        status: b.status,
                        collectionType: b.collectionType,
                        appointmentDate: b.appointmentDate,
                        appointmentTime: b.appointmentTime,
                        paymentMethod: b.paymentMethod,
                        paymentStatus: b.paymentStatus,
                        pickupOtp: b.tracking?.otp || null,
                        phlebotomist: b.phlebotomistId || null,
                        items: b.items || { tests: [], packages: [] },
                        billSummary: b.billSummary || {},
                        reportFile: b.reportFile || null,
                        patientReports: b.patientReports || [],
                        isAllReportsUploaded: b.status === 'Completed',
                        hasAnyReport,
                        createdAt: b.createdAt
                    },
                    reports: {
                        hasAnyReport,
                        isAllReportsUploaded: b.status === 'Completed',
                        reportFile: b.reportFile || null,
                        patientReports: b.patientReports || []
                    },
                    createdAt: b.createdAt,
                    updatedAt: b.updatedAt
                };
            });

        // 5. Merge, Sort Latest First & Paginate
        const combined = [...enrichedRequests, ...standaloneBookings].sort(
            (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
        );

        const total = combined.length;
        const paginatedData = combined.slice(skip, skip + limit);

        res.status(200).json({
            success: true,
            total,
            count: paginatedData.length,
            totalPages: Math.ceil(total / limit) || 1,
            currentPage: page,
            data: paginatedData
        });
    } catch (error) {
        console.error("getUserLabPrescriptionRequests Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// 2A. GET SINGLE REQUEST DETAILS (Supports Request _id, HK-LREQ-..., Booking _id, ORD-RX-..., ORD-PR-...)
// @route   GET /user/labs/prescription-request/details/:requestId
// @access  Private (User)
// =========================================================================
const getUserLabPrescriptionRequestDetails = async (req, res) => {
    try {
        const { requestId } = req.params;
        const userId = req.user.id || req.user._id;

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "requestId parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.Types.ObjectId.isValid(cleanId);
        const query = {
            userId,
            ...(isObjectId ? { $or: [{ _id: cleanId }, { requestId: cleanId }] } : { requestId: cleanId })
        };

        let request = await LabPrescriptionRequest.findOne(query)
            .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
            .populate('userId', 'name phone email profilePic gender age')
            .lean();

        let preMatchedBooking = null;

        // FALLBACK: Agar frontend ne LabBooking._id ya bookingId (ORD-RX-... / ORD-PR-...) bheja ho
        if (!request) {
            preMatchedBooking = await LabBooking.findOne({
                userId,
                ...(isObjectId ? { $or: [{ _id: cleanId }, { bookingId: cleanId }] } : { bookingId: cleanId })
            })
                .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
                .populate('userId', 'name phone email profilePic gender age')
                .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
                .populate('prescriptionId', 'prescriptionImages')
                .lean();

            if (preMatchedBooking) {
                const bLabId = preMatchedBooking.labId?._id || preMatchedBooking.labId;
                request = await LabPrescriptionRequest.findOne({
                    userId,
                    $or: [
                        { bookingId: preMatchedBooking._id },
                        {
                            labId: bLabId,
                            appointmentDate: preMatchedBooking.appointmentDate,
                            appointmentTime: preMatchedBooking.appointmentTime,
                            createdAt: { $lte: preMatchedBooking.createdAt }
                        }
                    ]
                })
                    .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
                    .populate('userId', 'name phone email profilePic gender age')
                    .sort({ createdAt: -1 })
                    .lean();

                if (!request) {
                    request = await LabPrescriptionRequest.findOne({
                        userId,
                        labId: bLabId,
                        createdAt: { $lte: preMatchedBooking.createdAt }
                    })
                        .populate('labId', 'name phone email profileImage city state address rating totalReviews location isHomeCollectionAvailable isRapidServiceAvailable is24x7')
                        .populate('userId', 'name phone email profilePic gender age')
                        .sort({ createdAt: -1 })
                        .lean();
                }

                // Standalone Prescription-Based LabBooking fallback
                if (!request) {
                    request = {
                        _id: preMatchedBooking._id,
                        requestId: preMatchedBooking.bookingId,
                        userId: preMatchedBooking.userId,
                        labId: preMatchedBooking.labId,
                        prescriptionImage: preMatchedBooking.prescriptionId?.prescriptionImages?.[0] || null,
                        patients: preMatchedBooking.patients || [],
                        requestedTests: [
                            ...(preMatchedBooking.items?.tests || []).map(t => ({ name: t.name, price: t.price, productType: 'LabTest', masterId: t.testId })),
                            ...(preMatchedBooking.items?.packages || []).map(p => ({ name: p.name, price: p.price, productType: 'LabPackage', masterId: p.packageId }))
                        ],
                        collectionType: preMatchedBooking.collectionType,
                        appointmentDate: preMatchedBooking.appointmentDate,
                        appointmentTime: preMatchedBooking.appointmentTime,
                        address: preMatchedBooking.address,
                        status: preMatchedBooking.paymentStatus === 'Paid' || preMatchedBooking.status === 'Confirmed' ? 'Paid' : preMatchedBooking.status,
                        rejectReason: preMatchedBooking.cancelReason || null,
                        bookingId: preMatchedBooking._id,
                        bookingCode: preMatchedBooking.bookingId,
                        verifiedBill: {
                            items: [
                                ...(preMatchedBooking.items?.tests || []).map(t => ({ name: t.name, pricePerUnit: t.price, quantity: 1, totalPrice: t.price })),
                                ...(preMatchedBooking.items?.packages || []).map(p => ({ name: p.name, pricePerUnit: p.price, quantity: 1, totalPrice: p.price }))
                            ],
                            itemTotal: preMatchedBooking.billSummary?.itemTotal || 0,
                            deliveryCharge: preMatchedBooking.billSummary?.homeVisitCharge || 0,
                            totalAmount: preMatchedBooking.billSummary?.totalAmount || 0
                        },
                        createdAt: preMatchedBooking.createdAt,
                        updatedAt: preMatchedBooking.updatedAt
                    };
                }
            }
        }

        if (!request) {
            if (isObjectId) {
                const otherOwner = await LabPrescriptionRequest.findById(cleanId).select('userId requestId').lean()
                    || await LabBooking.findById(cleanId).select('userId bookingId').lean();
                if (otherOwner) {
                    console.warn(`⚠️ [LAB RX 403] ID ${cleanId} belongs to userId=${otherOwner.userId}, token userId=${userId}`);
                    return res.status(403).json({
                        success: false,
                        message: `Access denied: This lab prescription record belongs to another user (${otherOwner.userId}).`
                    });
                }
            }
            return res.status(404).json({ success: false, message: "Request details not found" });
        }

        const labId = request.labId?._id || request.labId;

        if (request.prescriptionImage) {
            request.prescriptionImage = formatLabAssetPath(request.prescriptionImage);
        }
        if (request.labId?.profileImage) {
            request.labId.profileImage = formatLabAssetPath(request.labId.profileImage);
        }

        // 1. Enrich User-Selected Tests (requestedTests) with Master + Lab Inventory Info
        const rawReqTests = Array.isArray(request.requestedTests) ? request.requestedTests : [];
        const masterIds = rawReqTests
            .map(rt => rt.masterId)
            .filter(id => id && mongoose.isValidObjectId(id))
            .map(id => new mongoose.Types.ObjectId(id));

        const [masterTests, masterPackages, labTests, labPackages] = await Promise.all([
            masterIds.length > 0
                ? MasterLabTest.find({ _id: { $in: masterIds } })
                    .select('testName testCode mainCategory category sampleType pretestPreparation standardMRP')
                    .lean()
                : [],
            masterIds.length > 0
                ? MasterLabPackage.find({ _id: { $in: masterIds } })
                    .select('packageName mainCategory category sampleTypes reportTime standardMRP')
                    .lean()
                : [],
            labId
                ? LabTest.find({ labId, isActive: true })
                    .select('_id masterTestId testName mainCategory sampleType reportTime amount discountPercent discountPrice precaution')
                    .lean()
                : [],
            labId
                ? LabPackage.find({ labId, isActive: true })
                    .select('_id masterPackageId packageName mainCategory sampleTypes reportTime mrp discountPercent offerPrice precaution')
                    .lean()
                : []
        ]);

        const masterTestMap = new Map(masterTests.map(t => [String(t._id), t]));
        const masterPkgMap = new Map(masterPackages.map(p => [String(p._id), p]));

        const labTestByMasterMap = new Map();
        const labTestByNameMap = new Map();
        labTests.forEach(lt => {
            if (lt.masterTestId) labTestByMasterMap.set(String(lt.masterTestId), lt);
            labTestByMasterMap.set(String(lt._id), lt);
            if (lt.testName) labTestByNameMap.set(lt.testName.trim().toLowerCase(), lt);
        });

        const labPkgByMasterMap = new Map();
        const labPkgByNameMap = new Map();
        labPackages.forEach(lp => {
            if (lp.masterPackageId) labPkgByMasterMap.set(String(lp.masterPackageId), lp);
            labPkgByMasterMap.set(String(lp._id), lp);
            if (lp.packageName) labPkgByNameMap.set(lp.packageName.trim().toLowerCase(), lp);
        });

        const enrichedRequestedTests = rawReqTests.map(rt => {
            const mId = rt.masterId ? String(rt.masterId) : null;
            const lowerName = (rt.name || '').trim().toLowerCase();

            const masterTest = mId ? masterTestMap.get(mId) : null;
            const masterPkg = mId ? masterPkgMap.get(mId) : null;
            const labTest = (mId && labTestByMasterMap.get(mId)) || labTestByNameMap.get(lowerName) || null;
            const labPkg = (mId && labPkgByMasterMap.get(mId)) || labPkgByNameMap.get(lowerName) || null;

            const isPkg = rt.productType === 'LabPackage' || Boolean(masterPkg || labPkg);
            const labSellingPrice = isPkg
                ? (labPkg?.offerPrice ?? labPkg?.mrp ?? null)
                : (labTest?.discountPrice ?? labTest?.amount ?? null);

            const mrp = isPkg
                ? (labPkg?.mrp ?? masterPkg?.standardMRP ?? rt.price ?? 0)
                : (labTest?.amount ?? masterTest?.standardMRP ?? rt.price ?? 0);

            const effectivePrice = Number(
                labSellingPrice !== null
                    ? labSellingPrice
                    : (rt.price && rt.price > 0 ? rt.price : mrp)
            );

            return {
                _id: rt._id,
                masterId: rt.masterId || null,
                productType: rt.productType || (isPkg ? 'LabPackage' : 'Manual'),
                name: rt.name || labTest?.testName || labPkg?.packageName || masterTest?.testName || masterPkg?.packageName || "Diagnostic Test",
                price: effectivePrice,
                mrp: Number(mrp) || 0,
                labPrice: labSellingPrice !== null ? Number(labSellingPrice) : null,
                inLabInventory: Boolean(labTest || labPkg),
                labTestId: labTest?._id || null,
                labPackageId: labPkg?._id || null,
                testCode: masterTest?.testCode || null,
                mainCategory: labTest?.mainCategory || labPkg?.mainCategory || masterTest?.mainCategory || masterPkg?.mainCategory || null,
                category: masterTest?.category || masterPkg?.category || null,
                sampleType: labTest?.sampleType || masterTest?.sampleType || (labPkg?.sampleTypes?.[0] || masterPkg?.sampleTypes?.[0]) || null,
                reportTime: labTest?.reportTime || labPkg?.reportTime || masterPkg?.reportTime || null,
                pretestPreparation: labTest?.precaution || labPkg?.precaution || masterTest?.pretestPreparation || null
            };
        });

        // 2. Billing Summary & Action Flags
        const bill = request.verifiedBill || {};
        const billedItems = Array.isArray(bill.items) ? bill.items : [];
        const isBillGenerated = ['Bill Generated', 'Pending Payment', 'Paid'].includes(request.status);
        const canPayNow = ['Bill Generated', 'Pending Payment'].includes(request.status);
        const isPaid = request.status === 'Paid';
        const canCancel = !['Paid', 'Rejected', 'Cancelled', 'Expired'].includes(request.status);
        const isCodAvailable = await isCodEnabled('Lab', userId);

        const billingSummary = {
            isBillGenerated,
            canPayNow,
            isPaid,
            canCancel,
            isCodAvailable,
            itemsCount: billedItems.length,
            itemTotal: Number(bill.itemTotal || 0),
            taxableTotal: Number(bill.taxableTotal || 0),
            cgstTotal: Number(bill.cgstTotal || 0),
            sgstTotal: Number(bill.sgstTotal || 0),
            deliveryCharge: Number(bill.deliveryCharge || 0),
            totalAmount: Number(bill.totalAmount || 0),
            items: billedItems
        };

        // 3. Fetch Linked Converted LabBooking (Priority 1: Direct request.bookingId)
        let convertedBooking = null;
        let bookingDoc = preMatchedBooking;

        if (!bookingDoc && request.bookingId) {
            bookingDoc = await LabBooking.findById(request.bookingId)
                .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
                .lean();
        }

        if (!bookingDoc && (isPaid || request.status === 'Pending Payment')) {
            bookingDoc = await LabBooking.findOne({
                userId,
                labId,
                bookingType: 'Prescription-Based',
                appointmentDate: request.appointmentDate,
                appointmentTime: request.appointmentTime,
                createdAt: { $gte: request.createdAt }
            })
                .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
                .sort({ createdAt: -1 })
                .lean();

            if (!bookingDoc && isPaid) {
                bookingDoc = await LabBooking.findOne({
                    userId,
                    labId,
                    bookingType: 'Prescription-Based',
                    createdAt: { $gte: request.createdAt }
                })
                    .populate('phlebotomistId', 'name phone vehicleNumber vehicleType profilePic status location')
                    .sort({ createdAt: -1 })
                    .lean();
            }
        }

        if (bookingDoc) {
            const patientsWithReports = (bookingDoc.patients || []).map(p => {
                const matchedReport = (bookingDoc.patientReports || []).find(
                    pr => String(pr.patientId) === String(p.patientId)
                );
                return {
                    patientId: p.patientId,
                    name: p.name,
                    age: p.age,
                    gender: p.gender,
                    relation: p.relation,
                    hasReport: Boolean(matchedReport?.reportFile || p.medicalReport),
                    reportUrl: matchedReport?.reportFile || p.medicalReport || null
                };
            });

            convertedBooking = {
                _id: bookingDoc._id,
                bookingId: bookingDoc.bookingId,
                status: bookingDoc.status,
                collectionType: bookingDoc.collectionType,
                appointmentDate: bookingDoc.appointmentDate,
                appointmentTime: bookingDoc.appointmentTime,
                paymentMethod: bookingDoc.paymentMethod,
                paymentStatus: bookingDoc.paymentStatus,
                paymentDetails: bookingDoc.paymentDetails || null,
                pickupOtp: bookingDoc.tracking?.otp || null,
                phlebotomist: bookingDoc.phlebotomistId || null,
                items: bookingDoc.items || { tests: [], packages: [] },
                billSummary: bookingDoc.billSummary || {},
                timestamps: {
                    startedAt: bookingDoc.startedAt || null,
                    arrivedAt: bookingDoc.arrivedAt || null,
                    collectedAt: bookingDoc.collectedAt || null,
                    sampleTransitStartedAt: bookingDoc.sampleTransitStartedAt || null,
                    sampleDeliveredToLabAt: bookingDoc.sampleDeliveredToLabAt || null,
                    depositedAt: bookingDoc.depositedAt || null
                },
                reportFile: bookingDoc.reportFile || null,
                patientReports: bookingDoc.patientReports || [],
                patientsWithReports,
                isAllReportsUploaded: bookingDoc.status === 'Completed',
                hasAnyReport: (bookingDoc.patientReports && bookingDoc.patientReports.length > 0) || Boolean(bookingDoc.reportFile),
                createdAt: bookingDoc.createdAt,
                updatedAt: bookingDoc.updatedAt
            };
        }

        // 4. End-to-End Prescription + Booking Timeline Builder
        const terminalStates = ['Rejected', 'Cancelled', 'Expired'];
        const isTerminalRequest = terminalStates.includes(request.status) || convertedBooking?.status === 'Cancelled';
        const isVisitLab = request.collectionType === 'Visit Lab';

        const prescriptionSteps = [
            {
                key: 'Pending Review',
                stage: 'Prescription',
                title: 'Prescription Uploaded',
                description: 'Prescription uploaded and appointment slot reserved for lab verification.',
                timestamp: request.createdAt
            },
            {
                key: 'Reviewing',
                stage: 'Prescription',
                title: 'Under Lab Review',
                description: 'Laboratory is reviewing your prescription and confirming test availability.',
                timestamp: null
            },
            {
                key: 'Bill Generated',
                stage: 'Prescription',
                title: 'Quotation Ready',
                description: 'Lab has verified tests and generated the bill quotation.',
                timestamp: isBillGenerated ? request.updatedAt : null
            },
            {
                key: 'Paid',
                stage: 'Prescription',
                title: 'Payment & Booking Confirmed',
                description: 'Order confirmed and forwarded to laboratory operations.',
                timestamp: convertedBooking?.createdAt || null
            }
        ];

        const bookingSteps = [];
        if (!isVisitLab) {
            bookingSteps.push(
                {
                    key: 'Phlebotomist Assigned',
                    stage: 'Collection',
                    title: 'Phlebotomist Assigned',
                    description: 'Phlebotomist assigned for home sample collection.',
                    timestamp: null
                },
                {
                    key: 'Arrived',
                    stage: 'Collection',
                    title: 'Phlebotomist Arrived',
                    description: 'Phlebotomist reached your pickup address.',
                    timestamp: convertedBooking?.timestamps?.arrivedAt || null
                },
                {
                    key: 'Sample Collected',
                    stage: 'Collection',
                    title: 'Sample Collected',
                    description: 'Sample collected and barcoded.',
                    timestamp: convertedBooking?.timestamps?.collectedAt || null
                },
                {
                    key: 'Sample on the way to lab',
                    stage: 'Collection',
                    title: 'Sample In-Transit',
                    description: 'Sample is on the way to the laboratory.',
                    timestamp: convertedBooking?.timestamps?.sampleTransitStartedAt || null
                }
            );
        }

        bookingSteps.push(
            {
                key: 'Sample Delivered to Lab',
                stage: 'Lab Processing',
                title: 'Delivered to Lab',
                description: 'Sample received at laboratory desk.',
                timestamp: convertedBooking?.timestamps?.sampleDeliveredToLabAt || convertedBooking?.timestamps?.depositedAt || null
            },
            {
                key: 'Testing',
                stage: 'Lab Processing',
                title: 'Testing in Progress',
                description: 'Diagnostic analysis is currently underway.',
                timestamp: null
            },
            {
                key: 'Report Generated',
                stage: 'Lab Processing',
                title: 'Report Generated',
                description: 'Results recorded; report uploading.',
                timestamp: null
            },
            {
                key: 'Completed',
                stage: 'Lab Processing',
                title: 'Completed',
                description: 'All diagnostic reports are ready to download.',
                timestamp: convertedBooking?.isAllReportsUploaded ? convertedBooking?.updatedAt : null
            }
        );

        const allSteps = [...prescriptionSteps, ...bookingSteps];

        let activeKey = request.status;
        if (request.status === 'Pending Payment') {
            activeKey = 'Bill Generated';
        } else if (request.status === 'Paid' && convertedBooking) {
            const aliasMap = {
                'Confirmed': 'Paid',
                'Pending': 'Paid',
                'Sample Deposited': 'Sample Delivered to Lab'
            };
            activeKey = aliasMap[convertedBooking.status] || convertedBooking.status;
        }

        const activeIndex = allSteps.findIndex(s => s.key === activeKey);

        const timelineSteps = allSteps.map((step, idx) => {
            const isCompleted = !isTerminalRequest && activeIndex !== -1 ? idx <= activeIndex : false;
            const isCurrent = !isTerminalRequest && step.key === activeKey;
            return {
                stepNumber: idx + 1,
                stage: step.stage,
                statusKey: step.key,
                title: step.title,
                description: step.description,
                timestamp: step.timestamp || (isCurrent ? (convertedBooking?.updatedAt || request.updatedAt) : null),
                isCompleted,
                isCurrent
            };
        });

        if (isTerminalRequest) {
            const termStatus = convertedBooking?.status === 'Cancelled' ? 'Cancelled' : request.status;
            timelineSteps.push({
                stepNumber: timelineSteps.length + 1,
                stage: 'Closed',
                statusKey: termStatus,
                title: `Request ${termStatus}`,
                description: request.rejectReason || `Prescription request marked as ${termStatus}.`,
                timestamp: convertedBooking?.updatedAt || request.updatedAt,
                isCompleted: true,
                isCurrent: true,
                isFailed: true
            });
        }

        // 5. Final Consolidated Response
        res.status(200).json({
            success: true,
            data: {
                ...request,
                requestedTests: enrichedRequestedTests,
                requestedTestsCount: enrichedRequestedTests.length,
                tests: enrichedRequestedTests,
                billingSummary,
                convertedBooking,
                reports: convertedBooking
                    ? {
                        hasAnyReport: convertedBooking.hasAnyReport,
                        isAllReportsUploaded: convertedBooking.isAllReportsUploaded,
                        reportFile: convertedBooking.reportFile,
                        patientReports: convertedBooking.patientReports
                    }
                    : {
                        hasAnyReport: false,
                        isAllReportsUploaded: false,
                        reportFile: null,
                        patientReports: []
                    },
                trackingTimeline: {
                    currentStage: convertedBooking ? 'Lab Booking' : 'Prescription Verification',
                    currentStatus: convertedBooking ? convertedBooking.status : request.status,
                    prescriptionStatus: request.status,
                    bookingStatus: convertedBooking ? convertedBooking.status : null,
                    currentStepNumber: isTerminalRequest ? timelineSteps.length : (activeIndex !== -1 ? activeIndex + 1 : 1),
                    totalSteps: timelineSteps.length,
                    isTerminal: isTerminalRequest,
                    terminalReason: request.rejectReason || null,
                    steps: timelineSteps
                }
            }
        });
    } catch (error) {
        console.error("getUserLabPrescriptionRequestDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// Helper: Maps LabPrescriptionRequest.verifiedBill.items into LabBooking.items.{tests, packages}
const mapVerifiedBillToBookingItems = async (request) => {
    const bill = request.verifiedBill || {};
    const tests = [];
    const packages = [];

    // Backward compatibility: agar purane records me tests/packages direct ho
    if (Array.isArray(bill.tests) && bill.tests.length > 0) {
        bill.tests.forEach(t => {
            tests.push({
                testId: t.testId || null,
                price: Number(t.pricePerUnit ?? t.price ?? 0),
                name: t.name,
                precaution: t.precaution || ""
            });
        });
    }
    if (Array.isArray(bill.packages) && bill.packages.length > 0) {
        bill.packages.forEach(p => {
            packages.push({
                packageId: p.packageId || null,
                price: Number(p.pricePerUnit ?? p.price ?? 0),
                name: p.name,
                precaution: p.precaution || ""
            });
        });
    }

    // Primary path: verifiedBill.items (saved by submitLabReviewBill)
    if (tests.length === 0 && packages.length === 0 && Array.isArray(bill.items)) {
        const reqTests = request.requestedTests || [];

        for (const item of bill.items) {
            const itemName = String(item.name || "Diagnostic Test").trim();
            const unitPrice = Number(item.pricePerUnit ?? item.totalPrice ?? item.mrp ?? 0);

            // Match with user's original requestedTests to recover masterId & productType
            const matchedReq = reqTests.find(
                rt => rt.name && rt.name.trim().toLowerCase() === itemName.toLowerCase()
            );

            if (matchedReq?.productType === 'LabPackage') {
                let labPkgId = null;
                if (matchedReq.masterId) {
                    const labPkg = await LabPackage.findOne({
                        labId: request.labId,
                        $or: [{ _id: matchedReq.masterId }, { masterPackageId: matchedReq.masterId }]
                    }).select('_id precaution').lean();
                    labPkgId = labPkg?._id || matchedReq.masterId;
                }
                packages.push({
                    packageId: labPkgId,
                    price: unitPrice,
                    name: itemName,
                    precaution: ""
                });
            } else {
                // Check if item matches a LabPackage by name, else treat as LabTest
                const labPkgByName = await LabPackage.findOne({
                    labId: request.labId,
                    packageName: new RegExp(`^${itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
                }).select('_id precaution').lean();

                if (labPkgByName) {
                    packages.push({
                        packageId: labPkgByName._id,
                        price: unitPrice,
                        name: itemName,
                        precaution: labPkgByName.precaution || ""
                    });
                } else {
                    let labTestId = null;
                    let precaution = "";
                    if (matchedReq?.masterId) {
                        const labTest = await LabTest.findOne({
                            labId: request.labId,
                            $or: [{ _id: matchedReq.masterId }, { masterTestId: matchedReq.masterId }]
                        }).select('_id precaution').lean();
                        labTestId = labTest?._id || matchedReq.masterId;
                        precaution = labTest?.precaution || "";
                    } else {
                        const labTestByName = await LabTest.findOne({
                            labId: request.labId,
                            testName: new RegExp(`^${itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
                        }).select('_id precaution').lean();
                        labTestId = labTestByName?._id || null;
                        precaution = labTestByName?.precaution || "";
                    }
                    tests.push({
                        testId: labTestId,
                        price: unitPrice,
                        name: itemName,
                        precaution
                    });
                }
            }
        }
    }

    return { tests, packages };
};



// =========================================================================
// 3. PAY AND CONVERT LAB REQUEST (Saves direct bookingId & bookingCode link)
// @route   POST /user/labs/prescription-request/pay-confirm
// =========================================================================
const payAndConfirmLabRequest = async (req, res) => {
    try {
        const { requestId, paymentMethod = 'Online' } = req.body;
        const userId = req.user.id || req.user._id;

        const isObjectId = mongoose.Types.ObjectId.isValid(requestId);
        const query = { userId };
        if (isObjectId) query._id = requestId;
        else query.requestId = String(requestId).trim();

        const request = await LabPrescriptionRequest.findOne(query);
        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found." });
        }

        if (request.status !== 'Bill Generated') {
            return res.status(400).json({ success: false, message: `Request status is currently '${request.status}'.` });
        }

        const bill = request.verifiedBill || {};
        const tempBookingId = `ORD-RX-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        // RAZORPAY INTEGRATION: If Online, create order, wait for verify-payment to complete booking
        if (String(paymentMethod).toUpperCase() !== 'COD') {
            const rzpOrder = await createRazorpayOrder(bill.totalAmount, `receipt_${tempBookingId}`);
            request.status = 'Pending Payment';
            await request.save();

            return res.json({
                success: true,
                message: "Prescription checkout verified. Complete payment.",
                key_id: process.env.RAZORPAY_KEY_ID,
                amount: rzpOrder.amount,
                razorpayOrderId: rzpOrder.id,
                appointmentId: request._id,
                requestId: request.requestId
            });
        }

        // Permanent Prescription record
        const presc = await Prescription.create({
            userId,
            prescriptionImages: [request.prescriptionImage],
            isManualUpload: true
        });

        // Properly map verifiedBill.items into LabBooking.items
        const mappedItems = await mapVerifiedBillToBookingItems(request);

        const finalBooking = await LabBooking.create({
            bookingId: tempBookingId,
            userId,
            labId: request.labId,
            patients: request.patients,
            prescriptionId: presc._id,
            bookingType: 'Prescription-Based',
            items: mappedItems,
            collectionType: request.collectionType,
            address: request.address,
            appointmentDate: request.appointmentDate,
            appointmentTime: request.appointmentTime,
            billSummary: {
                itemTotal: bill.itemTotal || 0,
                homeVisitCharge: bill.deliveryCharge ?? bill.homeVisitCharge ?? 0,
                totalAmount: bill.totalAmount || 0
            },
            paymentMethod: 'COD',
            paymentStatus: 'Pending',
            status: 'Confirmed',
            tracking: {
                otp: Math.floor(100000 + Math.random() * 900000).toString()
            }
        });

        request.status = 'Paid';
        request.bookingId = finalBooking._id;
        request.bookingCode = finalBooking.bookingId;
        await request.save();

        try {
            await notifyAdminsAndVendor(
                request.labId,
                'lab',
                "Prescription Lab Booking Confirmed (COD)!",
                `Prescription order #${finalBooking.bookingId} has been confirmed.`,
                { bookingId: finalBooking._id.toString(), type: 'new_lab_booking' }
            );
        } catch (e) {}

        res.status(201).json({
            success: true,
            message: "Prescription order confirmed with COD successfully!",
            data: finalBooking
        });
    } catch (error) {
        console.error("payAndConfirmLabRequest Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};



// =========================================================================
// 4. VERIFY LAB PRESCRIPTION PAYMENT SIGNATURE (Saves direct bookingId & bookingCode link)
// @route   POST /user/labs/prescription-request/verify-payment
// =========================================================================
const verifyLabPrescriptionPayment = async (req, res) => {
    try {
        const userId = req.user.id || req.user._id;
        const {
            appointmentId,
            requestId,
            razorpayOrderId,
            razorpayPaymentId,
            razorpaySignature,
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature
        } = req.body;

        const orderId = razorpayOrderId || razorpay_order_id;
        const paymentId = razorpayPaymentId || razorpay_payment_id;
        const signature = razorpaySignature || razorpay_signature;
        const targetId = appointmentId || requestId;

        if (!targetId || !paymentId) {
            return res.status(400).json({ success: false, message: "appointmentId/requestId and razorpayPaymentId are required." });
        }

        let isVerified = false;
        if (orderId && signature) {
            isVerified = verifyRazorpaySignature(orderId, paymentId, signature);
        }

        if (!isVerified && (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV)) {
            isVerified = true;
        }

        if (!isVerified) {
            return res.status(400).json({ success: false, message: "Signature verification failed." });
        }

        const isObjectId = mongoose.Types.ObjectId.isValid(targetId);
        const query = {
            userId,
            ...(isObjectId ? { _id: targetId } : { requestId: String(targetId).trim() })
        };

        const request = await LabPrescriptionRequest.findOne(query);
        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found." });
        }

        let rzpDetails = null;
        try {
            if (signature) {
                rzpDetails = await fetchAndMapRazorpayPayment(paymentId, signature);
            }
        } catch (e) {}

        if (!rzpDetails) {
            rzpDetails = {
                razorpayPaymentId: paymentId,
                razorpayOrderId: orderId || "",
                razorpaySignature: signature || "",
                method: 'Online',
                amount: Number(request.verifiedBill?.totalAmount || 0),
                currency: "INR",
                status: 'captured',
                paidAt: new Date()
            };
        }

        // Permanent Prescription record
        const presc = await Prescription.create({
            userId: request.userId,
            prescriptionImages: [request.prescriptionImage],
            isManualUpload: true
        });

        // Properly map verifiedBill.items into LabBooking.items
        const mappedItems = await mapVerifiedBillToBookingItems(request);

        const finalBooking = await LabBooking.create({
            bookingId: `ORD-RX-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            userId,
            labId: request.labId,
            patients: request.patients,
            prescriptionId: presc._id,
            bookingType: 'Prescription-Based',
            items: mappedItems,
            collectionType: request.collectionType,
            address: request.address,
            appointmentDate: request.appointmentDate,
            appointmentTime: request.appointmentTime,
            billSummary: {
                itemTotal: request.verifiedBill?.itemTotal || 0,
                homeVisitCharge: request.verifiedBill?.deliveryCharge ?? request.verifiedBill?.homeVisitCharge ?? 0,
                totalAmount: request.verifiedBill?.totalAmount || 0
            },
            paymentMethod: 'Online',
            paymentStatus: 'Paid',
            status: 'Confirmed',
            paymentDetails: rzpDetails,
            tracking: {
                otp: Math.floor(100000 + Math.random() * 900000).toString()
            }
        });

        request.status = 'Paid';
        request.bookingId = finalBooking._id;
        request.bookingCode = finalBooking.bookingId;
        await request.save();

        try {
            await notifyAdminsAndVendor(
                request.labId,
                'lab',
                "New Lab Booking Confirmed!",
                `Paid Lab booking #${finalBooking.bookingId} has been successfully verified.`,
                { bookingId: finalBooking._id.toString(), type: 'new_lab_booking' }
            );
        } catch (e) {}

        res.status(201).json({
            success: true,
            message: "Prescription payment verified and order placed successfully!",
            data: finalBooking
        });
    } catch (error) {
        console.error("verifyLabPrescriptionPayment Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// @desc    Retry Online Payment for a Pending Lab Booking (Generates Fresh Razorpay Order)
// @route   POST /user/labs/retry-payment
// @access  Private (User)
const retryLabPayment = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        const { bookingId } = req.body;

        if (!bookingId) {
            return res.status(400).json({ 
                success: false, 
                message: "bookingId is required to retry payment." 
            });
        }

        // 1. Locate Booking by MongoDB _id or Custom bookingId
        const isObjectId = mongoose.isValidObjectId(bookingId);
        const query = {
            userId,
            $or: [
                { _id: isObjectId ? new mongoose.Types.ObjectId(bookingId) : new mongoose.Types.ObjectId() },
                { bookingId: String(bookingId).trim() }
            ]
        };

        const booking = await LabBooking.findOne(query);

        if (!booking) {
            return res.status(404).json({ 
                success: false, 
                message: "Lab booking record not found." 
            });
        }

        // 2. Validate Payment State
        if (booking.paymentStatus === 'Paid' || booking.status === 'Confirmed') {
            return res.status(400).json({ 
                success: false, 
                message: "This booking is already paid and confirmed." 
            });
        }

        if (booking.paymentMethod === 'COD') {
            return res.status(400).json({ 
                success: false, 
                message: "This is a Cash on Collection (COD) booking. No online payment required." 
            });
        }

        const totalPayable = Number(booking.billSummary?.totalAmount || 0);
        if (totalPayable <= 0) {
            return res.status(400).json({ 
                success: false, 
                message: "Payable amount is ₹0. No payment required." 
            });
        }

        // 3. Generate Fresh Razorpay Order for the same Booking
        const receiptId = `rcpt_retry_${booking.bookingId}_${Date.now().toString().slice(-4)}`;
        const rzpOrder = await createRazorpayOrder(totalPayable, receiptId);

        // Update Razorpay Order ID reference in booking
        if (!booking.paymentDetails) {
            booking.paymentDetails = {};
        }
        booking.paymentDetails.razorpayOrderId = rzpOrder.id;
        booking.paymentMethod = 'Online';
        booking.paymentStatus = 'Pending';
        await booking.save();

        console.log(`💳 [DEBUG: retryLabPayment] Fresh Razorpay Order #${rzpOrder.id} created for Booking #${booking.bookingId}`);

        // 4. Return Razorpay Checkout Payload to Frontend
        return res.status(200).json({
            success: true,
            message: "Fresh Razorpay payment order generated. Please complete payment.",
            key_id: process.env.RAZORPAY_KEY_ID,
            amount: rzpOrder.amount, // in paise (e.g. 53900 for ₹539)
            razorpayOrderId: rzpOrder.id,
            bookingId: booking.bookingId,
            bookingMongoId: booking._id,
            totalPayable: totalPayable
        });

    } catch (error) {
        console.error("retryLabPayment Error:", error);
        return res.status(500).json({ 
            success: false, 
            message: error.message || "Internal Server Error in retryLabPayment." 
        });
    }
};

// @desc    Get Only Categories (Single Flat Array)
// @route   GET /user/labs/categories/all
// @access  Public
const getAllCategories = async (req, res) => {
    try {
        // 1. Fetch all distinct categories and mainCategories from tests and packages
        const [testMainCats, pkgMainCats, testSubCats, pkgSubCats] = await Promise.all([
            MasterLabTest.distinct("mainCategory", { isActive: true }),
            MasterLabPackage.distinct("mainCategory", { isActive: true }),
            MasterLabTest.distinct("category", { isActive: true }),
            MasterLabPackage.distinct("category", { isActive: true })
        ]);

        // 2. Combine and deduplicate into one single list
        const categorySet = new Set(
            [...testMainCats, ...pkgMainCats, ...testSubCats, ...pkgSubCats]
                .filter(c => c && typeof c === 'string' && c.trim() !== '')
                .map(c => c.trim())
        );

        // Ensure primary categories are always present
        categorySet.add("Pathology");
        categorySet.add("Radiology");

        const categories = Array.from(categorySet).sort();

        // 3. Return ONLY the category array
        res.status(200).json({
            success: true,
            data: categories
        });
    } catch (error) {
        console.error("getAllCategories Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Get Tests By Selected Category (Prioritizes tests in vendor inventory first)
// @route   GET /user/labs/category-tests
// @access  Public
const getTestsByCategory = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const { category, search, labId, vendorId } = req.query;

        let matchQuery = { isActive: true };

        // 1. Matches against either mainCategory OR category dynamically
        if (category && category.trim() !== "" && category.trim().toLowerCase() !== "all") {
            const catRegex = new RegExp(`^${category.trim()}$`, "i");
            matchQuery.$or = [
                { mainCategory: catRegex },
                { category: catRegex }
            ];
        }

        // Optional keyword search
        if (search && search.trim() !== "") {
            matchQuery.testName = new RegExp(search.trim(), "i");
        }

        const targetVendorId = labId || vendorId;
        const isValidVendorObjectId = targetVendorId && mongoose.isValidObjectId(targetVendorId);

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },

            // 2. Lookup active vendor offerings in labtests
            {
                $lookup: {
                    from: "labtests",
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },

            // 3. Calculate vendor inventory presence & prices
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    // Calculate lowest available price, fallback to standardMRP if no vendor listed
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: { $min: "$vendorList.discountPrice" },
                            else: "$standardMRP"
                        }
                    },
                    // 🌟 Flag: 1 if ANY vendor has added this test to inventory, 0 if not
                    hasVendor: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: 1,
                            else: 0
                        }
                    },
                    // Optional: Flag if added by a specific labId passed in query
                    isSpecificVendorTest: isValidVendorObjectId ? {
                        $cond: {
                            if: {
                                $in: [
                                    new mongoose.Types.ObjectId(targetVendorId),
                                    "$vendorList.labId"
                                ]
                            },
                            then: 1,
                            else: 0
                        }
                    } : { $literal: 0 }
                }
            },

            // 4. Clean projection
            {
                $project: {
                    vendorList: 0,
                    __v: 0
                }
            },

            // 5. 🌟 SORTING PRIORITY: Tests with vendor in inventory ALWAYS appear first
            {
                $sort: {
                    isSpecificVendorTest: -1,
                    hasVendor: -1,      // 👈 Tests in vendor inventory first (1 before 0)
                    vendorCount: -1,    // 👈 More offering labs first
                    testName: 1         // 👈 Alphabetical fallback
                }
            },

            // 6. 20-item pagination
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.status(200).json({
            success: true,
            category: category || "All",
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) {
        console.error("getTestsByCategory Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 1. GET DYNAMIC LIST OF BODY PARTS / ORGANS (Pulls directly from DB, auto-detects new admin categories)
// @route   GET /user/labs/body-parts
// @access  Public
const getBodyPartsList = async (req, res) => {
    try {
        // Fetch all distinct categories currently stored in database
        const categories = await MasterLabTest.distinct("category", { isActive: true });

        // Non-body-part terms to filter out (diseases, symptoms, routine types)
        const nonOrganExclusion = /fever|allergy|infection|viral|routine|wellness|general|covid|immune|inflammation/i;

        const organSet = new Set();

        categories.forEach(cat => {
            if (cat && typeof cat === 'string' && cat.trim() !== '') {
                const cleanCat = cat.trim();

                // If it is not a symptom or non-organ term, process as a body part / organ
                if (!nonOrganExclusion.test(cleanCat)) {
                    // Clean suffixes (e.g. "Kidney Health" -> "Kidney", "Heart Care" -> "Heart")
                    const normalized = cleanCat
                        .replace(/\b(health|care|tests?|panel|checkup|profile)\b/gi, '')
                        .trim();

                    if (normalized.length > 2) {
                        // Capitalize first letter
                        const formatted = normalized.charAt(0).toUpperCase() + normalized.slice(1);
                        organSet.add(formatted);
                    }
                }
            }
        });

        const dynamicBodyParts = Array.from(organSet).sort();

        res.status(200).json({
            success: true,
            totalCount: dynamicBodyParts.length,
            data: dynamicBodyParts
        });
    } catch (error) {
        console.error("getBodyPartsList Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET TESTS BY SELECTED BODY PART (100% Dynamic, Vendor Inventory Prioritized First, Deduplicated)
// @route   GET /user/labs/body-part-tests
// @access  Public
const getTestsByBodyPart = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const { bodyPart, search, labId, vendorId } = req.query;

        if (!bodyPart || bodyPart.trim() === "") {
            return res.status(400).json({
                success: false,
                message: "Query parameter 'bodyPart' is required."
            });
        }

        const cleanPart = bodyPart.trim();
        const partRegex = new RegExp(cleanPart, "i");

        // Optional standard medical synonyms helper (complements dynamic search without breaking it)
        const medicalSynonyms = {
            "kidney": [/kidney/i, /renal/i, /kft/i, /rft/i, /creatinine/i, /microalbumin/i],
            "liver": [/liver/i, /lft/i, /hepatic/i, /bilirubin/i, /sgpt/i],
            "heart": [/heart/i, /cardiac/i, /lipid/i, /ecg/i, /troponin/i],
            "lungs": [/lung/i, /pulmonary/i, /chest/i, /respiratory/i]
        };

        const lowerKey = cleanPart.toLowerCase();
        const searchPatterns = medicalSynonyms[lowerKey] || [partRegex];

        // Match tests where category, testName, or parameters match the organ
        let matchQuery = {
            isActive: true,
            $or: [
                { category: { $in: searchPatterns } },
                { testName: { $in: searchPatterns } },
                { parameters: { $in: searchPatterns } }
            ]
        };

        if (search && search.trim() !== "") {
            matchQuery.testName = new RegExp(search.trim(), "i");
        }

        const targetVendorId = labId || vendorId;
        const isValidVendorObjectId = targetVendorId && mongoose.isValidObjectId(targetVendorId);

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },

            // Lookup active vendor offerings in labtests
            {
                $lookup: {
                    from: "labtests",
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },

            // Compute vendor inventory presence & prices
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: { $min: "$vendorList.discountPrice" },
                            else: "$standardMRP"
                        }
                    },
                    // 🌟 Flag: 1 if this test is present in any active lab inventory, 0 if not
                    hasVendor: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: 1,
                            else: 0
                        }
                    },
                    isSpecificVendorTest: isValidVendorObjectId ? {
                        $cond: {
                            if: {
                                $in: [
                                    new mongoose.Types.ObjectId(targetVendorId),
                                    "$vendorList.labId"
                                ]
                            },
                            then: 1,
                            else: 0
                        }
                    } : { $literal: 0 }
                }
            },

            {
                $project: {
                    vendorList: 0,
                    __v: 0
                }
            },

            // 🌟 SORTING ENGINE: Tests in vendor inventory ALWAYS appear first
            {
                $sort: {
                    isSpecificVendorTest: -1,
                    hasVendor: -1,      // 👈 1 (in lab inventory) before 0
                    vendorCount: -1,    // 👈 more offering labs first
                    testName: 1         // 👈 alphabetical
                }
            },

            // 20-item pagination
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.status(200).json({
            success: true,
            bodyPart: cleanPart,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) {
        console.error("getTestsByBodyPart Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 1. GET ALL UNIQUE MAIN CATEGORIES (100% Dynamic from DB)
// @route   GET /user/labs/main-categories
// @access  Public
const getMainCategories = async (req, res) => {
    try {
        // Fetch distinct mainCategory values directly from both tests and packages
        const [testMainCats, pkgMainCats] = await Promise.all([
            MasterLabTest.distinct("mainCategory", { isActive: true }),
            MasterLabPackage.distinct("mainCategory", { isActive: true })
        ]);

        // Deduplicate and filter out empty values
        const categories = Array.from(
            new Set([...testMainCats, ...pkgMainCats].filter(c => c && typeof c === 'string' && c.trim() !== ''))
        ).map(c => c.trim()).sort();

        res.status(200).json({
            success: true,
            totalCount: categories.length,
            data: categories // e.g. ["Clinical Pathology", "Endocrinology", "Genetics", "Microbiology", "Parasitology", "Pathology", "Radiology"]
        });
    } catch (error) {
        console.error("getUniqueMainCategories Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. GET TESTS BY SELECTED MAIN CATEGORY (Vendor Inventory Prioritized First, 100% Dynamic)
// @route   GET /user/labs/main-category-tests
// @access  Public
const getTestsByMainCategory = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const { mainCategory, search, labId, vendorId } = req.query;

        if (!mainCategory || mainCategory.trim() === "") {
            return res.status(400).json({
                success: false,
                message: "Query parameter 'mainCategory' is required."
            });
        }

        const cleanCategory = mainCategory.trim();

        // 1. Case-insensitive exact match for mainCategory
        let matchQuery = {
            isActive: true,
            mainCategory: new RegExp(`^${cleanCategory}$`, "i")
        };

        if (search && search.trim() !== "") {
            matchQuery.testName = new RegExp(search.trim(), "i");
        }

        const targetVendorId = labId || vendorId;
        const isValidVendorObjectId = targetVendorId && mongoose.isValidObjectId(targetVendorId);

        const aggregate = MasterLabTest.aggregate([
            { $match: matchQuery },

            // 2. Lookup active vendor offerings in labtests
            {
                $lookup: {
                    from: "labtests",
                    localField: "_id",
                    foreignField: "masterTestId",
                    as: "vendorList",
                    pipeline: [{ $match: { isActive: true } }]
                }
            },

            // 3. Compute counts & vendor inventory flags
            {
                $addFields: {
                    vendorCount: { $size: "$vendorList" },
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: { $min: "$vendorList.discountPrice" },
                            else: "$standardMRP"
                        }
                    },
                    // 🌟 Flag: 1 if this test is present in any active lab inventory, 0 if not
                    hasVendor: {
                        $cond: {
                            if: { $gt: [{ $size: "$vendorList" }, 0] },
                            then: 1,
                            else: 0
                        }
                    },
                    // Optional: Flag if added by a specific labId passed in query
                    isSpecificVendorTest: isValidVendorObjectId ? {
                        $cond: {
                            if: {
                                $in: [
                                    new mongoose.Types.ObjectId(targetVendorId),
                                    "$vendorList.labId"
                                ]
                            },
                            then: 1,
                            else: 0
                        }
                    } : { $literal: 0 }
                }
            },

            {
                $project: {
                    vendorList: 0,
                    __v: 0
                }
            },

            // 4. 🌟 SORTING PRIORITY: Tests with active lab vendors come FIRST, non-inventory tests come LAST
            {
                $sort: {
                    isSpecificVendorTest: -1,
                    hasVendor: -1,      // 👈 1 (in lab inventory) before 0
                    vendorCount: -1,    // 👈 Higher offering lab count first
                    testName: 1         // 👈 Alphabetical fallback
                }
            },

            // 5. 20-item pagination facet
            {
                $facet: {
                    metadata: [{ $count: "total" }],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const result = await aggregate;
        const total = result[0].metadata[0]?.total || 0;

        res.status(200).json({
            success: true,
            mainCategory: cleanCategory,
            total,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: result[0].data
        });
    } catch (error) {
        console.error("getTestsByMainCategory Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Unified Search & Browse API for ALL Lab Tests and Packages (Supports Partial & Related Keyword Matching)
// @route   GET /user/labs/search-all
// @access  Public
const searchAllTestsAndPackages = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const skip = (page - 1) * limit;

        const rawSearch = (req.query.search || req.query.query || req.query.q || '').trim();
        const rawType = (req.query.type || 'All').trim().toLowerCase(); // 'all', 'test'/'labtest', 'package'/'labpackage'
        const mainCategory = (req.query.mainCategory || '').trim();
        const category = (req.query.category || '').trim();
        const gender = (req.query.gender || '').trim();
        const labId = (req.query.labId || req.query.vendorId || '').trim();

        const includeTests = !['package', 'labpackage', 'packages'].includes(rawType);
        const includePackages = !['test', 'labtest', 'tests'].includes(rawType);

        const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const escapedSearch = escapeRegex(rawSearch);
        const searchTokens = rawSearch
            .split(/[\s,]+/)
            .map(t => t.trim())
            .filter(Boolean)
            .map(t => escapeRegex(t));

        const fetchCap = skip + limit;

        // =====================================================================
        // CASE A: SPECIFIC LAB INVENTORY SEARCH (?labId=...)
        // =====================================================================
        if (labId && mongoose.isValidObjectId(labId)) {
            const labObjectId = new mongoose.Types.ObjectId(labId);

            // 1. Lab Tests Pipeline
            const labTestMatch = { labId: labObjectId, isActive: true };
            if (mainCategory) labTestMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');

            const testPipeline = [
                { $match: labTestMatch },
                {
                    $lookup: {
                        from: 'masterlabtests',
                        localField: 'masterTestId',
                        foreignField: '_id',
                        as: 'master'
                    }
                },
                { $unwind: { path: '$master', preserveNullAndEmptyArrays: true } }
            ];

            if (category) {
                testPipeline.push({
                    $match: { 'master.category': new RegExp(`^${escapeRegex(category)}$`, 'i') }
                });
            }
            if (gender) {
                testPipeline.push({
                    $match: { 'master.gender': { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] } }
                });
            }

            if (rawSearch) {
                const tokenNameMatches = searchTokens.map(tok => ({ testName: { $regex: tok, $options: 'i' } }));
                testPipeline.push({
                    $match: {
                        $or: [
                            { testName: { $regex: escapedSearch, $options: 'i' } },
                            ...(tokenNameMatches.length > 1 ? [{ $and: tokenNameMatches }] : []),
                            { mainCategory: { $regex: escapedSearch, $options: 'i' } },
                            { 'master.category': { $regex: escapedSearch, $options: 'i' } },
                            { 'master.testCode': { $regex: escapedSearch, $options: 'i' } },
                            { 'master.parameters': { $regex: escapedSearch, $options: 'i' } },
                            { description: { $regex: escapedSearch, $options: 'i' } }
                        ]
                    }
                });
            }

            testPipeline.push({
                $addFields: {
                    relevanceScore: rawSearch
                        ? {
                            $cond: [
                                { $regexMatch: { input: { $ifNull: ['$testName', ''] }, regex: `^${escapedSearch}`, options: 'i' } },
                                3,
                                {
                                    $cond: [
                                        { $regexMatch: { input: { $ifNull: ['$testName', ''] }, regex: escapedSearch, options: 'i' } },
                                        2,
                                        1
                                    ]
                                }
                            ]
                        }
                        : 0
                }
            });

            testPipeline.push({
                $project: {
                    _id: 1,
                    itemType: { $literal: 'LabTest' },
                    productType: { $literal: 'LabTest' },
                    masterId: '$masterTestId',
                    labTestId: '$_id',
                    labPackageId: { $literal: null },
                    name: '$testName',
                    code: '$master.testCode',
                    mainCategory: '$mainCategory',
                    category: { $ifNull: ['$master.category', 'General'] },
                    sampleType: '$sampleType',
                    sampleTypes: {
                        $cond: [{ $ifNull: ['$sampleType', false] }, ['$sampleType'], []]
                    },
                    gender: { $ifNull: ['$master.gender', 'Both'] },
                    standardMRP: '$amount',
                    minPrice: { $ifNull: ['$discountPrice', '$amount'] },
                    mrp: '$amount',
                    discountPercent: '$discountPercent',
                    reportTime: '$reportTime',
                    pretestPreparation: { $ifNull: ['$precaution', '$master.pretestPreparation'] },
                    parameters: { $ifNull: ['$master.parameters', []] },
                    testNames: { $literal: [] },
                    testCount: { $size: { $ifNull: ['$master.parameters', []] } },
                    packageImage: { $literal: null },
                    vendorCount: { $literal: 1 },
                    hasVendor: { $literal: 1 },
                    inLabInventory: { $literal: true },
                    relevanceScore: 1
                }
            });

            testPipeline.push({ $sort: { relevanceScore: -1, name: 1 } });
            testPipeline.push({
                $facet: {
                    metadata: [{ $count: 'total' }],
                    items: [{ $limit: fetchCap }]
                }
            });

            // 2. Lab Packages Pipeline
            const labPkgMatch = { labId: labObjectId, isActive: true };
            if (mainCategory) labPkgMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
            if (category) labPkgMatch.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
            if (gender) labPkgMatch.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };

            const pkgPipeline = [
                { $match: labPkgMatch },
                {
                    $lookup: {
                        from: 'masterlabtests',
                        localField: 'tests',
                        foreignField: '_id',
                        as: 'testsData',
                        pipeline: [{ $project: { _id: 0, testName: 1 } }]
                    }
                }
            ];

            if (rawSearch) {
                const tokenNameMatches = searchTokens.map(tok => ({ packageName: { $regex: tok, $options: 'i' } }));
                pkgPipeline.push({
                    $match: {
                        $or: [
                            { packageName: { $regex: escapedSearch, $options: 'i' } },
                            ...(tokenNameMatches.length > 1 ? [{ $and: tokenNameMatches }] : []),
                            { mainCategory: { $regex: escapedSearch, $options: 'i' } },
                            { category: { $regex: escapedSearch, $options: 'i' } },
                            { shortDescription: { $regex: escapedSearch, $options: 'i' } },
                            { description: { $regex: escapedSearch, $options: 'i' } },
                            { tags: { $regex: escapedSearch, $options: 'i' } },
                            { 'testsData.testName': { $regex: escapedSearch, $options: 'i' } }
                        ]
                    }
                });
            }

            pkgPipeline.push({
                $addFields: {
                    relevanceScore: rawSearch
                        ? {
                            $cond: [
                                { $regexMatch: { input: { $ifNull: ['$packageName', ''] }, regex: `^${escapedSearch}`, options: 'i' } },
                                3,
                                {
                                    $cond: [
                                        { $regexMatch: { input: { $ifNull: ['$packageName', ''] }, regex: escapedSearch, options: 'i' } },
                                        2,
                                        1
                                    ]
                                }
                            ]
                        }
                        : 0
                }
            });

            pkgPipeline.push({
                $project: {
                    _id: 1,
                    itemType: { $literal: 'LabPackage' },
                    productType: { $literal: 'LabPackage' },
                    masterId: { $ifNull: ['$masterPackageId', '$_id'] },
                    labTestId: { $literal: null },
                    labPackageId: '$_id',
                    name: '$packageName',
                    code: { $literal: null },
                    mainCategory: { $ifNull: ['$mainCategory', 'Pathology'] },
                    category: { $ifNull: ['$category', 'Package'] },
                    sampleType: { $arrayElemAt: [{ $ifNull: ['$sampleTypes', '$sampleType'] }, 0] },
                    sampleTypes: { $ifNull: ['$sampleTypes', { $ifNull: ['$sampleType', []] }] },
                    gender: { $ifNull: ['$gender', 'Both'] },
                    standardMRP: '$mrp',
                    minPrice: { $ifNull: ['$offerPrice', '$mrp'] },
                    mrp: '$mrp',
                    discountPercent: '$discountPercent',
                    reportTime: '$reportTime',
                    pretestPreparation: '$precaution',
                    parameters: { $literal: [] },
                    testNames: '$testsData.testName',
                    testCount: { $size: { $ifNull: ['$tests', []] } },
                    packageImage: '$packageImage',
                    vendorCount: { $literal: 1 },
                    hasVendor: { $literal: 1 },
                    inLabInventory: { $literal: true },
                    relevanceScore: 1
                }
            });

            pkgPipeline.push({ $sort: { relevanceScore: -1, name: 1 } });
            pkgPipeline.push({
                $facet: {
                    metadata: [{ $count: 'total' }],
                    items: [{ $limit: fetchCap }]
                }
            });

            const [testRes, pkgRes] = await Promise.all([
                includeTests ? LabTest.aggregate(testPipeline) : Promise.resolve([{ metadata: [], items: [] }]),
                includePackages ? LabPackage.aggregate(pkgPipeline) : Promise.resolve([{ metadata: [], items: [] }])
            ]);

            const totalTests = testRes[0]?.metadata[0]?.total || 0;
            const totalPackages = pkgRes[0]?.metadata[0]?.total || 0;
            const total = totalTests + totalPackages;

            const combined = [...(testRes[0]?.items || []), ...(pkgRes[0]?.items || [])];
            combined.sort((a, b) => {
                if ((b.relevanceScore || 0) !== (a.relevanceScore || 0)) return (b.relevanceScore || 0) - (a.relevanceScore || 0);
                return String(a.name || '').localeCompare(String(b.name || ''));
            });

            const paginatedData = combined.slice(skip, skip + limit);

            return res.status(200).json({
                success: true,
                scope: 'Lab',
                labId,
                search: rawSearch,
                total,
                totalTests,
                totalPackages,
                count: paginatedData.length,
                currentPage: page,
                totalPages: Math.ceil(total / limit),
                data: paginatedData
            });
        }

        // =====================================================================
        // CASE B: GLOBAL CATALOG SEARCH (ALL MasterLabTest + MasterLabPackage)
        // =====================================================================

        // 1. Master Tests Pipeline
        const testMatch = { isActive: true };
        if (mainCategory) testMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
        if (category) testMatch.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
        if (gender) testMatch.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };

        if (rawSearch) {
            const tokenNameMatches = searchTokens.map(tok => ({ testName: { $regex: tok, $options: 'i' } }));
            testMatch.$or = [
                { testName: { $regex: escapedSearch, $options: 'i' } },
                ...(tokenNameMatches.length > 1 ? [{ $and: tokenNameMatches }] : []),
                { testCode: { $regex: escapedSearch, $options: 'i' } },
                { mainCategory: { $regex: escapedSearch, $options: 'i' } },
                { category: { $regex: escapedSearch, $options: 'i' } },
                { parameters: { $regex: escapedSearch, $options: 'i' } }
            ];
        }

        const masterTestPipeline = [
            { $match: testMatch },
            {
                $lookup: {
                    from: 'labtests',
                    localField: '_id',
                    foreignField: 'masterTestId',
                    as: 'vendorList',
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: '$vendorList' },
                    hasVendor: { $cond: [{ $gt: [{ $size: '$vendorList' }, 0] }, 1, 0] },
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: '$vendorList' }, 0] },
                            then: { $min: '$vendorList.discountPrice' },
                            else: '$standardMRP'
                        }
                    },
                    relevanceScore: rawSearch
                        ? {
                            $cond: [
                                { $regexMatch: { input: { $ifNull: ['$testName', ''] }, regex: `^${escapedSearch}`, options: 'i' } },
                                3,
                                {
                                    $cond: [
                                        { $regexMatch: { input: { $ifNull: ['$testName', ''] }, regex: escapedSearch, options: 'i' } },
                                        2,
                                        1
                                    ]
                                }
                            ]
                        }
                        : 0
                }
            },
            {
                $project: {
                    _id: 1,
                    itemType: { $literal: 'LabTest' },
                    productType: { $literal: 'LabTest' },
                    masterId: '$_id',
                    name: '$testName',
                    code: '$testCode',
                    mainCategory: '$mainCategory',
                    category: { $ifNull: ['$category', 'General'] },
                    sampleType: '$sampleType',
                    sampleTypes: {
                        $cond: [{ $ifNull: ['$sampleType', false] }, ['$sampleType'], []]
                    },
                    gender: { $ifNull: ['$gender', 'Both'] },
                    standardMRP: '$standardMRP',
                    minPrice: '$minPrice',
                    pretestPreparation: '$pretestPreparation',
                    parameters: { $ifNull: ['$parameters', []] },
                    testNames: { $literal: [] },
                    testCount: { $size: { $ifNull: ['$parameters', []] } },
                    packageImage: { $literal: null },
                    vendorCount: 1,
                    hasVendor: 1,
                    inLabInventory: { $gt: ['$vendorCount', 0] },
                    relevanceScore: 1
                }
            },
            { $sort: { relevanceScore: -1, hasVendor: -1, vendorCount: -1, name: 1 } },
            {
                $facet: {
                    metadata: [{ $count: 'total' }],
                    items: [{ $limit: fetchCap }]
                }
            }
        ];

        // 2. Master Packages Pipeline
        const pkgMatch = { isActive: true };
        if (mainCategory) pkgMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
        if (category) pkgMatch.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
        if (gender) pkgMatch.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };

        const masterPkgPipeline = [
            { $match: pkgMatch },
            {
                $lookup: {
                    from: 'masterlabtests',
                    localField: 'tests',
                    foreignField: '_id',
                    as: 'testsData',
                    pipeline: [{ $project: { _id: 0, testName: 1 } }]
                }
            }
        ];

        if (rawSearch) {
            const tokenNameMatches = searchTokens.map(tok => ({ packageName: { $regex: tok, $options: 'i' } }));
            masterPkgPipeline.push({
                $match: {
                    $or: [
                        { packageName: { $regex: escapedSearch, $options: 'i' } },
                        ...(tokenNameMatches.length > 1 ? [{ $and: tokenNameMatches }] : []),
                        { mainCategory: { $regex: escapedSearch, $options: 'i' } },
                        { category: { $regex: escapedSearch, $options: 'i' } },
                        { shortDescription: { $regex: escapedSearch, $options: 'i' } },
                        { tags: { $regex: escapedSearch, $options: 'i' } },
                        { lifestyleTags: { $regex: escapedSearch, $options: 'i' } },
                        { 'testsData.testName': { $regex: escapedSearch, $options: 'i' } }
                    ]
                }
            });
        }

        masterPkgPipeline.push(
            {
                $lookup: {
                    from: 'labpackages',
                    localField: '_id',
                    foreignField: 'masterPackageId',
                    as: 'vendorList',
                    pipeline: [{ $match: { isActive: true } }]
                }
            },
            {
                $addFields: {
                    vendorCount: { $size: '$vendorList' },
                    hasVendor: { $cond: [{ $gt: [{ $size: '$vendorList' }, 0] }, 1, 0] },
                    minPrice: {
                        $cond: {
                            if: { $gt: [{ $size: '$vendorList' }, 0] },
                            then: { $min: '$vendorList.offerPrice' },
                            else: '$standardMRP'
                        }
                    },
                    relevanceScore: rawSearch
                        ? {
                            $cond: [
                                { $regexMatch: { input: { $ifNull: ['$packageName', ''] }, regex: `^${escapedSearch}`, options: 'i' } },
                                3,
                                {
                                    $cond: [
                                        { $regexMatch: { input: { $ifNull: ['$packageName', ''] }, regex: escapedSearch, options: 'i' } },
                                        2,
                                        1
                                    ]
                                }
                            ]
                        }
                        : 0
                }
            },
            {
                $project: {
                    _id: 1,
                    itemType: { $literal: 'LabPackage' },
                    productType: { $literal: 'LabPackage' },
                    masterId: '$_id',
                    name: '$packageName',
                    code: { $literal: null },
                    mainCategory: { $ifNull: ['$mainCategory', 'Pathology'] },
                    category: { $ifNull: ['$category', 'Package'] },
                    sampleType: { $arrayElemAt: [{ $ifNull: ['$sampleTypes', []] }, 0] },
                    sampleTypes: { $ifNull: ['$sampleTypes', []] },
                    gender: { $ifNull: ['$gender', 'Both'] },
                    standardMRP: '$standardMRP',
                    minPrice: '$minPrice',
                    reportTime: '$reportTime',
                    pretestPreparation: {
                        $cond: [
                            { $gt: [{ $size: { $ifNull: ['$preparations', []] } }, 0] },
                            { $reduce: { input: '$preparations', initialValue: '', in: { $cond: [{ $eq: ['$$value', ''] }, '$$this', { $concat: ['$$value', ', ', '$$this'] }] } } },
                            ''
                        ]
                    },
                    parameters: { $literal: [] },
                    testNames: '$testsData.testName',
                    testCount: { $size: { $ifNull: ['$tests', []] } },
                    packageImage: '$packageImage',
                    vendorCount: 1,
                    hasVendor: 1,
                    inLabInventory: { $gt: ['$vendorCount', 0] },
                    relevanceScore: 1
                }
            },
            { $sort: { relevanceScore: -1, hasVendor: -1, vendorCount: -1, name: 1 } },
            {
                $facet: {
                    metadata: [{ $count: 'total' }],
                    items: [{ $limit: fetchCap }]
                }
            }
        );

        const [testRes, pkgRes] = await Promise.all([
            includeTests ? MasterLabTest.aggregate(masterTestPipeline) : Promise.resolve([{ metadata: [], items: [] }]),
            includePackages ? MasterLabPackage.aggregate(masterPkgPipeline) : Promise.resolve([{ metadata: [], items: [] }])
        ]);

        const totalTests = testRes[0]?.metadata[0]?.total || 0;
        const totalPackages = pkgRes[0]?.metadata[0]?.total || 0;
        const total = totalTests + totalPackages;

        const combined = [...(testRes[0]?.items || []), ...(pkgRes[0]?.items || [])];

        // Global merge sort: Relevance -> Vendor Availability -> Vendor Count -> Name
        combined.sort((a, b) => {
            if ((b.relevanceScore || 0) !== (a.relevanceScore || 0)) return (b.relevanceScore || 0) - (a.relevanceScore || 0);
            if ((b.hasVendor || 0) !== (a.hasVendor || 0)) return (b.hasVendor || 0) - (a.hasVendor || 0);
            if ((b.vendorCount || 0) !== (a.vendorCount || 0)) return (b.vendorCount || 0) - (a.vendorCount || 0);
            return String(a.name || '').localeCompare(String(b.name || ''));
        });

        const paginatedData = combined.slice(skip, skip + limit);

        res.status(200).json({
            success: true,
            scope: 'Global',
            search: rawSearch,
            total,
            totalTests,
            totalPackages,
            count: paginatedData.length,
            currentPage: page,
            totalPages: Math.ceil(total / limit),
            data: paginatedData
        });
    } catch (error) {
        console.error('searchAllTestsAndPackages Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 1. USER: GET ALL LAB TESTS (Lab Inventory Tests First, Remaining Tests After)
// @route   GET /user/labs/all-tests
// @access  Private (User - protect('user'))
// =========================================================================
const getAllUserLabTests = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, parseInt(req.query.limit, 10) || 20);
        const skip = (page - 1) * limit;

        const { search, mainCategory, category, gender, labId } = req.query;

        const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();

        const matchQuery = { isActive: true };

        if (mainCategory && String(mainCategory).trim() !== '') {
            matchQuery.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
        }
        if (category && String(category).trim() !== '') {
            matchQuery.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
        }
        if (gender && String(gender).trim() !== '') {
            matchQuery.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };
        }
        if (search && String(search).trim() !== '') {
            const searchRx = new RegExp(escapeRegex(search), 'i');
            matchQuery.$or = [
                { testName: searchRx },
                { testCode: searchRx },
                { category: searchRx },
                { mainCategory: searchRx },
                { parameters: searchRx }
            ];
        }

        const isValidLabId = labId && mongoose.isValidObjectId(String(labId).trim());
        const targetLabObjId = isValidLabId ? new mongoose.Types.ObjectId(String(labId).trim()) : null;

        const result = await MasterLabTest.aggregate([
            { $match: matchQuery },

            // Lookup active LabTest entries from Approved & Active Labs
            {
                $lookup: {
                    from: 'labtests',
                    let: { mTestId: '$_id' },
                    pipeline: [
                        {
                            $match: {
                                $expr: { $eq: ['$masterTestId', '$$mTestId'] },
                                isActive: true
                            }
                        },
                        {
                            $lookup: {
                                from: 'labs',
                                localField: 'labId',
                                foreignField: '_id',
                                as: 'labInfo'
                            }
                        },
                        { $unwind: '$labInfo' },
                        {
                            $match: {
                                'labInfo.isActive': true,
                                'labInfo.profileStatus': 'Approved'
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                labTestId: '$_id',
                                labId: '$labInfo._id',
                                labName: '$labInfo.name',
                                city: '$labInfo.city',
                                profileImage: '$labInfo.profileImage',
                                amount: '$amount',
                                discountPercent: '$discountPercent',
                                discountPrice: { $ifNull: ['$discountPrice', '$amount'] },
                                reportTime: '$reportTime',
                                testType: '$testType',
                                precaution: '$precaution'
                            }
                        },
                        { $sort: { discountPrice: 1 } }
                    ],
                    as: 'vendorList'
                }
            },

            {
                $addFields: {
                    vendorCount: { $size: '$vendorList' },
                    hasVendor: {
                        $cond: [{ $gt: [{ $size: '$vendorList' }, 0] }, 1, 0]
                    },
                    inLabInventory: {
                        $gt: [{ $size: '$vendorList' }, 0]
                    },
                    minPrice: {
                        $cond: [
                            { $gt: [{ $size: '$vendorList' }, 0] },
                            { $min: '$vendorList.discountPrice' },
                            { $ifNull: ['$standardMRP', 0] }
                        ]
                    },
                    isSpecificVendorTest: isValidLabId
                        ? {
                            $cond: [
                                { $in: [targetLabObjId, '$vendorList.labId'] },
                                1,
                                0
                            ]
                        }
                        : { $literal: 0 }
                }
            },

            // Priority Sort: Specific Lab (if passed) -> In Lab Inventory First -> Most Labs -> Alphabetical
            {
                $sort: {
                    isSpecificVendorTest: -1,
                    hasVendor: -1,
                    vendorCount: -1,
                    testName: 1
                }
            },

            {
                $project: {
                    _id: 1,
                    masterTestId: '$_id',
                    testName: 1,
                    testCode: 1,
                    mainCategory: 1,
                    category: 1,
                    sampleType: 1,
                    gender: 1,
                    parameters: 1,
                    pretestPreparation: 1,
                    standardMRP: 1,
                    minPrice: 1,
                    inLabInventory: 1,
                    vendorCount: 1,
                    labs: '$vendorList'
                }
            },

            {
                $facet: {
                    metadata: [
                        {
                            $group: {
                                _id: null,
                                total: { $sum: 1 },
                                inventoryTestsCount: {
                                    $sum: { $cond: ['$inLabInventory', 1, 0] }
                                },
                                otherTestsCount: {
                                    $sum: { $cond: ['$inLabInventory', 0, 1] }
                                }
                            }
                        }
                    ],
                    data: [{ $skip: skip }, { $limit: limit }]
                }
            }
        ]);

        const meta = result[0]?.metadata?.[0] || {
            total: 0,
            inventoryTestsCount: 0,
            otherTestsCount: 0
        };
        const items = result[0]?.data || [];

        return res.status(200).json({
            success: true,
            total: meta.total,
            inventoryTestsCount: meta.inventoryTestsCount,
            otherTestsCount: meta.otherTestsCount,
            count: items.length,
            currentPage: page,
            totalPages: Math.ceil(meta.total / limit) || 1,
            data: items
        });
    } catch (error) {
        console.error('getAllUserLabTests Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. USER: GET ALL LAB PACKAGES (Lab Inventory Packages First, Remaining Packages After)
// @route   GET /user/labs/all-packages
// @access  Private (User - protect('user'))
// =========================================================================
const getAllUserLabPackages = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, parseInt(req.query.limit, 10) || 20);
        const skip = (page - 1) * limit;

        const { search, mainCategory, category, gender, labId } = req.query;

        const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
        const isValidLabId = labId && mongoose.isValidObjectId(String(labId).trim());
        const targetLabObjId = isValidLabId ? new mongoose.Types.ObjectId(String(labId).trim()) : null;

        // 1. Master Packages Filter
        const masterMatch = { isActive: true };
        if (mainCategory && String(mainCategory).trim() !== '') {
            masterMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
        }
        if (category && String(category).trim() !== '') {
            masterMatch.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
        }
        if (gender && String(gender).trim() !== '') {
            masterMatch.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };
        }

        const masterPipeline = [
            { $match: masterMatch },
            {
                $lookup: {
                    from: 'masterlabtests',
                    localField: 'tests',
                    foreignField: '_id',
                    as: 'testsData',
                    pipeline: [{ $project: { _id: 0, testName: 1 } }]
                }
            }
        ];

        if (search && String(search).trim() !== '') {
            const searchRx = new RegExp(escapeRegex(search), 'i');
            masterPipeline.push({
                $match: {
                    $or: [
                        { packageName: searchRx },
                        { category: searchRx },
                        { mainCategory: searchRx },
                        { shortDescription: searchRx },
                        { tags: searchRx },
                        { 'testsData.testName': searchRx }
                    ]
                }
            });
        }

        masterPipeline.push(
            {
                $lookup: {
                    from: 'labpackages',
                    let: { mPkgId: '$_id' },
                    pipeline: [
                        {
                            $match: {
                                $expr: { $eq: ['$masterPackageId', '$$mPkgId'] },
                                isActive: true
                            }
                        },
                        {
                            $lookup: {
                                from: 'labs',
                                localField: 'labId',
                                foreignField: '_id',
                                as: 'labInfo'
                            }
                        },
                        { $unwind: '$labInfo' },
                        {
                            $match: {
                                'labInfo.isActive': true,
                                'labInfo.profileStatus': 'Approved'
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                labPackageId: '$_id',
                                labId: '$labInfo._id',
                                labName: '$labInfo.name',
                                city: '$labInfo.city',
                                profileImage: '$labInfo.profileImage',
                                mrp: '$mrp',
                                discountPercent: '$discountPercent',
                                offerPrice: { $ifNull: ['$offerPrice', '$mrp'] },
                                reportTime: '$reportTime'
                            }
                        },
                        { $sort: { offerPrice: 1 } }
                    ],
                    as: 'vendorList'
                }
            },
            {
                $project: {
                    _id: 1,
                    packageId: '$_id',
                    masterPackageId: '$_id',
                    packageName: 1,
                    shortDescription: { $ifNull: ['$shortDescription', ''] },
                    mainCategory: { $ifNull: ['$mainCategory', 'Pathology'] },
                    category: { $ifNull: ['$category', ''] },
                    sampleTypes: { $ifNull: ['$sampleTypes', []] },
                    reportTime: { $ifNull: ['$reportTime', '24 Hours'] },
                    isFastingRequired: { $ifNull: ['$isFastingRequired', false] },
                    gender: { $ifNull: ['$gender', 'Both'] },
                    ageGroup: { $ifNull: ['$ageGroup', 'All'] },
                    packageImage: { $ifNull: ['$packageImage', null] },
                    standardMRP: { $ifNull: ['$standardMRP', 0] },
                    testCount: { $size: { $ifNull: ['$tests', []] } },
                    testNames: '$testsData.testName',
                    isCustom: { $literal: false },
                    vendorCount: { $size: '$vendorList' },
                    hasVendor: {
                        $cond: [{ $gt: [{ $size: '$vendorList' }, 0] }, 1, 0]
                    },
                    inLabInventory: {
                        $gt: [{ $size: '$vendorList' }, 0]
                    },
                    minPrice: {
                        $cond: [
                            { $gt: [{ $size: '$vendorList' }, 0] },
                            { $min: '$vendorList.offerPrice' },
                            { $ifNull: ['$standardMRP', 0] }
                        ]
                    },
                    isSpecificVendorPackage: isValidLabId
                        ? {
                            $cond: [
                                { $in: [targetLabObjId, '$vendorList.labId'] },
                                1,
                                0
                            ]
                        }
                        : { $literal: 0 },
                    labs: '$vendorList'
                }
            }
        );

        // 2. Custom Lab Packages Filter (Created directly by Labs in LabPackage with masterPackageId: null)
        const customMatch = {
            isActive: true,
            $or: [{ isCustom: true }, { masterPackageId: null }]
        };
        if (mainCategory && String(mainCategory).trim() !== '') {
            customMatch.mainCategory = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
        }
        if (category && String(category).trim() !== '') {
            customMatch.category = new RegExp(`^${escapeRegex(category)}$`, 'i');
        }
        if (gender && String(gender).trim() !== '') {
            customMatch.gender = { $in: [new RegExp(`^${escapeRegex(gender)}$`, 'i'), 'Both'] };
        }

        const customPipeline = [
            { $match: customMatch },
            {
                $lookup: {
                    from: 'labs',
                    localField: 'labId',
                    foreignField: '_id',
                    as: 'labInfo'
                }
            },
            { $unwind: '$labInfo' },
            {
                $match: {
                    'labInfo.isActive': true,
                    'labInfo.profileStatus': 'Approved'
                }
            },
            {
                $lookup: {
                    from: 'masterlabtests',
                    localField: 'tests',
                    foreignField: '_id',
                    as: 'testsData',
                    pipeline: [{ $project: { _id: 0, testName: 1 } }]
                }
            }
        ];

        if (search && String(search).trim() !== '') {
            const searchRx = new RegExp(escapeRegex(search), 'i');
            customPipeline.push({
                $match: {
                    $or: [
                        { packageName: searchRx },
                        { category: searchRx },
                        { mainCategory: searchRx },
                        { shortDescription: searchRx },
                        { description: searchRx },
                        { tags: searchRx },
                        { 'testsData.testName': searchRx }
                    ]
                }
            });
        }

        customPipeline.push({
            $project: {
                _id: 1,
                packageId: '$_id',
                masterPackageId: { $literal: null },
                packageName: 1,
                shortDescription: { $ifNull: ['$shortDescription', { $ifNull: ['$description', ''] }] },
                mainCategory: { $ifNull: ['$mainCategory', 'Pathology'] },
                category: { $ifNull: ['$category', ''] },
                sampleTypes: { $ifNull: ['$sampleTypes', { $ifNull: ['$sampleType', []] }] },
                reportTime: { $ifNull: ['$reportTime', '24 Hours'] },
                isFastingRequired: { $ifNull: ['$isFastingRequired', false] },
                gender: { $ifNull: ['$gender', 'Both'] },
                ageGroup: { $ifNull: ['$ageGroup', 'All'] },
                packageImage: { $ifNull: ['$packageImage', null] },
                standardMRP: { $ifNull: ['$mrp', 0] },
                testCount: { $size: { $ifNull: ['$tests', []] } },
                testNames: '$testsData.testName',
                isCustom: { $literal: true },
                vendorCount: { $literal: 1 },
                hasVendor: { $literal: 1 },
                inLabInventory: { $literal: true },
                minPrice: { $ifNull: ['$offerPrice', '$mrp'] },
                isSpecificVendorPackage: isValidLabId
                    ? {
                        $cond: [
                            { $eq: ['$labInfo._id', targetLabObjId] },
                            1,
                            0
                        ]
                    }
                    : { $literal: 0 },
                labs: [
                    {
                        labPackageId: '$_id',
                        labId: '$labInfo._id',
                        labName: '$labInfo.name',
                        city: '$labInfo.city',
                        profileImage: '$labInfo.profileImage',
                        mrp: '$mrp',
                        discountPercent: '$discountPercent',
                        offerPrice: { $ifNull: ['$offerPrice', '$mrp'] },
                        reportTime: '$reportTime'
                    }
                ]
            }
        });

        const [masterPackages, customPackages] = await Promise.all([
            MasterLabPackage.aggregate(masterPipeline),
            LabPackage.aggregate(customPipeline)
        ]);

        // Merge & Sort: Specific Lab -> In Lab Inventory First -> Most Labs -> Alphabetical
        const combined = [...masterPackages, ...customPackages];
        combined.sort((a, b) => {
            if ((b.isSpecificVendorPackage || 0) !== (a.isSpecificVendorPackage || 0)) {
                return (b.isSpecificVendorPackage || 0) - (a.isSpecificVendorPackage || 0);
            }
            if ((b.hasVendor || 0) !== (a.hasVendor || 0)) {
                return (b.hasVendor || 0) - (a.hasVendor || 0);
            }
            if ((b.vendorCount || 0) !== (a.vendorCount || 0)) {
                return (b.vendorCount || 0) - (a.vendorCount || 0);
            }
            return String(a.packageName || '').localeCompare(String(b.packageName || ''));
        });

        const total = combined.length;
        const inventoryPackagesCount = combined.filter(p => p.inLabInventory).length;
        const otherPackagesCount = total - inventoryPackagesCount;

        // Clean internal sort keys before returning
        const paginatedData = combined.slice(skip, skip + limit).map(({ hasVendor, isSpecificVendorPackage, ...rest }) => rest);

        return res.status(200).json({
            success: true,
            total,
            inventoryPackagesCount,
            otherPackagesCount,
            count: paginatedData.length,
            currentPage: page,
            totalPages: Math.ceil(total / limit) || 1,
            data: paginatedData
        });
    } catch (error) {
        console.error('getAllUserLabPackages Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 1. PUBLIC: GET ALL LABS SORTED BY USER LOCATION (Nearby Labs First)
// @route   POST /user/labs/nearby
// @access  Public (No Token Required)
// =========================================================================
const getPublicNearbyLabs = async (req, res) => {
    try {
        const body = req.body || {};

        const toAssetUrl = (filePath) => {
            if (!filePath || typeof filePath !== 'string') return null;
            if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath;
            let clean = filePath.replace(/\\/g, '/').replace(/^public\//, '');
            if (!clean.startsWith('/')) clean = '/' + clean;
            return clean;
        };

        const BASE_LAT = typeof DEFAULT_LAT !== 'undefined' ? DEFAULT_LAT : 28.6139;
        const BASE_LNG = typeof DEFAULT_LNG !== 'undefined' ? DEFAULT_LNG : 77.2090;

        const rawLat = body.lat ?? body.latitude ?? body.userLat;
        const rawLng = body.lng ?? body.longitude ?? body.userLng;
        const search = body.search ? String(body.search).trim() : '';
        const city = body.city ? String(body.city).trim() : '';
        const state = body.state ? String(body.state).trim() : '';
        const country = body.country ? String(body.country).trim() : '';
        const strictCity = body.strictCity === 'true' || body.strictCity === true;

        const page = Math.max(1, parseInt(body.page ?? req.query?.page, 10) || 1);
        const limit = Math.max(1, parseInt(body.limit ?? req.query?.limit, 10) || 20);
        const skip = (page - 1) * limit;

        const parsedLat = Number(rawLat);
        const parsedLng = Number(rawLng);
        const hasUserCoords =
            rawLat !== undefined &&
            rawLng !== undefined &&
            String(rawLat).trim() !== '' &&
            String(rawLng).trim() !== '' &&
            Number.isFinite(parsedLat) &&
            Number.isFinite(parsedLng) &&
            (parsedLat !== 0 || parsedLng !== 0);

        const filterLat = hasUserCoords ? parsedLat : BASE_LAT;
        const filterLng = hasUserCoords ? parsedLng : BASE_LNG;

        const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
        const query = {
            profileStatus: 'Approved',
            isActive: true
        };

        if (strictCity && city) {
            query.city = new RegExp(`^${escapeRegex(city)}$`, 'i');
        }
        if (state) {
            query.state = new RegExp(`^${escapeRegex(state)}$`, 'i');
        }
        if (country) {
            query.country = new RegExp(`^${escapeRegex(country)}$`, 'i');
        }
        if (body.isHomeCollectionAvailable !== undefined) {
            query.isHomeCollectionAvailable =
                body.isHomeCollectionAvailable === 'true' || body.isHomeCollectionAvailable === true;
        }
        if (body.isRapidServiceAvailable !== undefined) {
            query.isRapidServiceAvailable =
                body.isRapidServiceAvailable === 'true' || body.isRapidServiceAvailable === true;
        }
        if (body.is24x7 !== undefined) {
            query.is24x7 = body.is24x7 === 'true' || body.is24x7 === true;
        }

        if (search) {
            const searchRx = new RegExp(escapeRegex(search), 'i');
            query.$or = [
                { name: searchRx },
                { city: searchRx },
                { state: searchRx },
                { address: searchRx }
            ];
        }

        const [labs, limitConfig] = await Promise.all([
            Lab.find(query)
                .select('name profileImage country state city address location rating totalReviews isHomeCollectionAvailable isRapidServiceAvailable isInsuranceAccepted acceptedInsurances is24x7 isOnline about documents.labImages documents.nablNumber')
                .lean(),
            VendorKMLimit.findOne({ vendorType: 'Lab', isActive: true }).lean()
        ]);

        const maxRadiusKm = limitConfig ? Number(limitConfig.kmLimit || 100) : 100;
        const labIds = labs.map((l) => l._id);

        const [testStats, packageStats] = await Promise.all([
            labIds.length > 0
                ? LabTest.aggregate([
                    { $match: { labId: { $in: labIds }, isActive: true } },
                    {
                        $group: {
                            _id: '$labId',
                            totalTests: { $sum: 1 },
                            minTestPrice: { $min: { $ifNull: ['$discountPrice', '$amount'] } }
                        }
                    }
                ])
                : [],
            labIds.length > 0
                ? LabPackage.aggregate([
                    { $match: { labId: { $in: labIds }, isActive: true } },
                    {
                        $group: {
                            _id: '$labId',
                            totalPackages: { $sum: 1 },
                            minPackagePrice: { $min: { $ifNull: ['$offerPrice', '$mrp'] } }
                        }
                    }
                ])
                : []
        ]);

        const testStatsMap = new Map(testStats.map((s) => [String(s._id), s]));
        const pkgStatsMap = new Map(packageStats.map((s) => [String(s._id), s]));

        const enrichedLabs = labs.map((lab) => {
            const labLat = Number(lab.location?.lat);
            const labLng = Number(lab.location?.lng);
            const hasLabCoords =
                Number.isFinite(labLat) &&
                Number.isFinite(labLng) &&
                (labLat !== 0 || labLng !== 0);

            const distance = hasLabCoords
                ? calculateHaversine(filterLat, filterLng, labLat, labLng)
                : null;

            const tStat = testStatsMap.get(String(lab._id));
            const pStat = pkgStatsMap.get(String(lab._id));

            const totalTestsCount = tStat?.totalTests || 0;
            const totalPackagesCount = pStat?.totalPackages || 0;
            const minTestPrice = tStat?.minTestPrice ?? Infinity;
            const minPackagePrice = pStat?.minPackagePrice ?? Infinity;
            const minCombined = Math.min(minTestPrice, minPackagePrice);

            const cityMatchScore =
                city && lab.city && lab.city.trim().toLowerCase() === city.toLowerCase() ? 1 : 0;

            return {
                _id: lab._id,
                name: lab.name,
                profileImage: toAssetUrl(lab.profileImage),
                gallery: (lab.documents?.labImages || []).map(toAssetUrl).filter(Boolean),
                nablNumber: lab.documents?.nablNumber || '',
                country: lab.country || '',
                state: lab.state || '',
                city: lab.city || '',
                address: lab.address || '',
                location: lab.location || { lat: 0, lng: 0 },
                about: lab.about || '',
                rating: lab.rating || 0,
                totalReviews: lab.totalReviews || 0,
                isHomeCollectionAvailable: Boolean(lab.isHomeCollectionAvailable),
                isRapidServiceAvailable: Boolean(lab.isRapidServiceAvailable),
                isInsuranceAccepted: Boolean(lab.isInsuranceAccepted),
                acceptedInsurances: lab.acceptedInsurances || [],
                is24x7: Boolean(lab.is24x7),
                isOnline: lab.isOnline ?? true,
                totalTestsCount,
                totalPackagesCount,
                startingPrice: minCombined === Infinity ? 0 : minCombined,
                distance: distance !== null ? Number(distance.toFixed(1)) : null,
                distanceText: distance !== null ? `${distance.toFixed(1)} km away` : 'N/A',
                isWithinRadius: distance !== null ? distance <= maxRadiusKm : false,
                _cityMatchScore: cityMatchScore
            };
        });

        enrichedLabs.sort((a, b) => {
            if (!hasUserCoords && city && a._cityMatchScore !== b._cityMatchScore) {
                return b._cityMatchScore - a._cityMatchScore;
            }
            if (a.distance === null && b.distance === null) {
                return String(a.name || '').localeCompare(String(b.name || ''));
            }
            if (a.distance === null) return 1;
            if (b.distance === null) return -1;
            if (a.distance !== b.distance) return a.distance - b.distance;
            return (b.rating || 0) - (a.rating || 0);
        });

        const total = enrichedLabs.length;
        const paginatedLabs = enrichedLabs
            .slice(skip, skip + limit)
            .map(({ _cityMatchScore, ...rest }) => rest);

        return res.status(200).json({
            success: true,
            locationApplied: hasUserCoords ? 'User Live Location' : 'Delhi (Default Base)',
            coordinatesUsed: { lat: filterLat, lng: filterLng },
            maxServiceRadiusKm: maxRadiusKm,
            total,
            count: paginatedLabs.length,
            currentPage: page,
            totalPages: Math.ceil(total / limit) || 1,
            data: paginatedLabs
        });
    } catch (error) {
        console.error('getPublicNearbyLabs Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. PUBLIC: GET LAB FULL DETAILS + ALL INVENTORY TESTS & PACKAGES
// @route   GET /user/labs/public-details/:id
// @access  Public (No Token Required)
// =========================================================================
const getPublicLabFullDetails = async (req, res) => {
    try {
        const { id } = req.params;
        const queryParams = req.query || {};

        const toAssetUrl = (filePath) => {
            if (!filePath || typeof filePath !== 'string') return null;
            if (filePath.startsWith('http://') || filePath.startsWith('https://')) return filePath;
            let clean = filePath.replace(/\\/g, '/').replace(/^public\//, '');
            if (!clean.startsWith('/')) clean = '/' + clean;
            return clean;
        };

        const rawLat = queryParams.lat ?? queryParams.latitude ?? queryParams.userLat;
        const rawLng = queryParams.lng ?? queryParams.longitude ?? queryParams.userLng;
        const search = queryParams.search ? String(queryParams.search).trim() : '';
        const mainCategory = queryParams.mainCategory ? String(queryParams.mainCategory).trim() : '';
        const testType = queryParams.testType ? String(queryParams.testType).trim() : '';

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                message: `Invalid Lab ID format: '${id}'`
            });
        }

        const lab = await Lab.findOne({
            _id: id,
            profileStatus: 'Approved',
            isActive: true
        })
            .select('name email phone alternatePhone country state city address location profileImage signatureImage about rating totalReviews isHomeCollectionAvailable isRapidServiceAvailable isInsuranceAccepted acceptedInsurances is24x7 isOnline documents.labImages documents.nablNumber createdAt')
            .lean();

        if (!lab) {
            return res.status(404).json({
                success: false,
                message: 'Lab not found or currently unavailable.'
            });
        }

        const parsedLat = Number(rawLat);
        const parsedLng = Number(rawLng);
        const hasUserCoords =
            rawLat !== undefined &&
            rawLng !== undefined &&
            String(rawLat).trim() !== '' &&
            String(rawLng).trim() !== '' &&
            Number.isFinite(parsedLat) &&
            Number.isFinite(parsedLng) &&
            (parsedLat !== 0 || parsedLng !== 0);

        const labLat = Number(lab.location?.lat);
        const labLng = Number(lab.location?.lng);
        const hasLabCoords =
            Number.isFinite(labLat) &&
            Number.isFinite(labLng) &&
            (labLat !== 0 || labLng !== 0);

        const distance = hasUserCoords && hasLabCoords
            ? await getDistance(parsedLat, parsedLng, labLat, labLng)
            : null;

        const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();
        const testQuery = { labId: id, isActive: true };
        const pkgQuery = { labId: id, isActive: true };

        if (mainCategory) {
            const catRx = new RegExp(`^${escapeRegex(mainCategory)}$`, 'i');
            testQuery.mainCategory = catRx;
            pkgQuery.mainCategory = catRx;
        }
        if (testType) {
            testQuery.testType = testType;
        }
        if (search) {
            const searchRx = new RegExp(escapeRegex(search), 'i');
            testQuery.$or = [{ testName: searchRx }, { description: searchRx }, { mainCategory: searchRx }];
            pkgQuery.$or = [{ packageName: searchRx }, { description: searchRx }, { category: searchRx }];
        }

        const [config, deliveryCharges, recentReviews, rawTests, rawPackages] = await Promise.all([
            Availability.findOne({ vendorId: id }).lean(),
            DeliveryCharge.findOne({ vendorId: id }).lean(),
            Review.find({ targetId: id, targetType: 'Lab' })
                .select('userName rating comment createdAt')
                .sort({ createdAt: -1 })
                .limit(10)
                .lean(),
            LabTest.find(testQuery)
                .populate('masterTestId', 'testName testCode mainCategory category sampleType parameters pretestPreparation detailedDescription faqs gender standardMRP')
                .sort({ testName: 1 })
                .lean(),
            LabPackage.find(pkgQuery)
                .populate({ path: 'tests', model: 'MasterLabTest', select: 'testName testCode mainCategory category sampleType parameters standardMRP' })
                .populate('masterPackageId')
                .sort({ packageName: 1 })
                .lean()
        ]);

        let openStatus = lab.is24x7 ? 'Open 24x7' : 'Closed';
        let timingLabel = lab.is24x7 ? 'Open 24 Hours' : 'Timings not set';
        let nextAvailableSlot = null;

        if (config) {
            const now = moment();
            if (!lab.is24x7) {
                timingLabel = `Open ${config.startTime} - ${config.endTime}`;
                const isOffDay = Array.isArray(config.offDays) && config.offDays.includes(now.format('dddd'));
                const startTime = moment(config.startTime, 'HH:mm');
                const endTime = moment(config.endTime, 'HH:mm');
                if (!isOffDay && now.isBetween(startTime, endTime)) {
                    openStatus = 'Open Now';
                }
            }

            const allSlots = generateTimeSlots(config);
            const todayStart = now.clone().startOf('day').toDate();
            const todayEnd = now.clone().endOf('day').toDate();

            const bookedCounts = await LabBooking.aggregate([
                {
                    $match: {
                        labId: lab._id,
                        appointmentDate: { $gte: todayStart, $lte: todayEnd },
                        status: { $nin: ['Cancelled', 'No-Show'] }
                    }
                },
                { $group: { _id: '$appointmentTime', count: { $sum: 1 } } }
            ]);

            for (const slot of allSlots) {
                const slotMoment = moment(slot.slotTime, 'HH:mm');
                if (slotMoment.isAfter(now)) {
                    const booking = bookedCounts.find(
                        (b) => b._id === slot.displayTime || b._id === slot.slotTime
                    );
                    const isFull =
                        config.maxClientsPerSlot > 0 &&
                        (booking ? booking.count : 0) >= config.maxClientsPerSlot;

                    if (!isFull) {
                        nextAvailableSlot = {
                            date: 'Today',
                            time: slot.displayTime,
                            slotTime: slot.slotTime
                        };
                        break;
                    }
                }
            }

            if (!nextAvailableSlot && allSlots.length > 0) {
                nextAvailableSlot = {
                    date: 'Tomorrow',
                    time: allSlots[0].displayTime,
                    slotTime: allSlots[0].slotTime
                };
            }
        }

        const tests = rawTests.map((t) => {
            const master = t.masterTestId || {};
            const finalPrice = t.discountPrice !== undefined && t.discountPrice !== null ? t.discountPrice : t.amount;
            return {
                _id: t._id,
                labTestId: t._id,
                masterTestId: master._id || t.masterTestId || null,
                testName: t.testName || master.testName || '',
                testCode: master.testCode || '',
                mainCategory: t.mainCategory || master.mainCategory || 'Pathology',
                category: master.category || 'General',
                sampleType: t.sampleType || master.sampleType || 'Blood',
                reportTime: t.reportTime || '24 Hours',
                precaution: t.precaution || master.pretestPreparation || '',
                description: t.description || '',
                testType: t.testType || 'Both',
                amount: Number(t.amount || 0),
                discountPercent: Number(t.discountPercent || 0),
                discountPrice: Number(finalPrice || 0),
                gender: master.gender || 'Both',
                parameters: master.parameters || [],
                customParameters: t.customParameters || [],
                isActive: t.isActive
            };
        });

        const packages = rawPackages.map((pkg) => {
            const master = pkg.masterPackageId || {};
            const unifiedMasterId = pkg.isCustom ? pkg._id : (master._id || pkg._id);
            const finalOfferPrice = pkg.offerPrice !== undefined && pkg.offerPrice !== null ? pkg.offerPrice : pkg.mrp;

            return {
                _id: pkg._id,
                labPackageId: pkg._id,
                masterPackageId: unifiedMasterId,
                isCustom: Boolean(pkg.isCustom),
                packageName: pkg.packageName,
                shortDescription: pkg.shortDescription || master.shortDescription || '',
                longDescription: pkg.longDescription || master.longDescription || '',
                description: pkg.description || pkg.shortDescription || master.shortDescription || '',
                mainCategory: pkg.mainCategory || master.mainCategory || 'Pathology',
                category: pkg.category || master.category || '',
                sampleTypes: (pkg.sampleTypes?.length ? pkg.sampleTypes : pkg.sampleType) || master.sampleTypes || [],
                reportTime: pkg.reportTime || master.reportTime || '24 Hours',
                isFastingRequired: pkg.isFastingRequired !== undefined ? pkg.isFastingRequired : Boolean(master.isFastingRequired),
                fastingDuration: pkg.fastingDuration || master.fastingDuration || '',
                preparations: (pkg.preparations?.length ? pkg.preparations : master.preparations) || [],
                precaution: pkg.precaution || '',
                detailedDescription: (pkg.detailedDescription?.length ? pkg.detailedDescription : master.detailedDescription) || [],
                faqs: (pkg.faqs?.length ? pkg.faqs : master.faqs) || [],
                gender: pkg.gender || master.gender || 'Both',
                ageGroup: pkg.ageGroup || master.ageGroup || 'All',
                tags: (pkg.tags?.length ? pkg.tags : master.tags) || [],
                lifestyleTags: (pkg.lifestyleTags?.length ? pkg.lifestyleTags : master.lifestyleTags) || [],
                packageImage: toAssetUrl(pkg.packageImage || master.packageImage || null),
                mrp: Number(pkg.mrp || 0),
                discountPercent: Number(pkg.discountPercent || 0),
                offerPrice: Number(finalOfferPrice || 0),
                totalTestsIncluded: pkg.totalTestsIncluded || (Array.isArray(pkg.tests) ? pkg.tests.length : 0),
                tests: pkg.tests || [],
                isActive: pkg.isActive
            };
        });

        const minTestPrice = tests.length > 0 ? Math.min(...tests.map((t) => t.discountPrice)) : Infinity;
        const minPackagePrice = packages.length > 0 ? Math.min(...packages.map((p) => p.offerPrice)) : Infinity;
        const startingPrice = Math.min(minTestPrice, minPackagePrice);

        return res.status(200).json({
            success: true,
            data: {
                labDetails: {
                    _id: lab._id,
                    name: lab.name,
                    email: lab.email || '',
                    phone: lab.phone || '',
                    alternatePhone: lab.alternatePhone || '',
                    country: lab.country || '',
                    state: lab.state || '',
                    city: lab.city || '',
                    address: lab.address || '',
                    location: lab.location || { lat: 0, lng: 0 },
                    profileImage: toAssetUrl(lab.profileImage),
                    gallery: (lab.documents?.labImages || []).map(toAssetUrl).filter(Boolean),
                    nablNumber: lab.documents?.nablNumber || '',
                    about: lab.about || '',
                    rating: lab.rating || 0,
                    totalReviews: lab.totalReviews || 0,
                    isHomeCollectionAvailable: Boolean(lab.isHomeCollectionAvailable),
                    isRapidServiceAvailable: Boolean(lab.isRapidServiceAvailable),
                    isInsuranceAccepted: Boolean(lab.isInsuranceAccepted),
                    acceptedInsurances: lab.acceptedInsurances || [],
                    is24x7: Boolean(lab.is24x7),
                    isOnline: lab.isOnline ?? true,
                    openStatus,
                    timingLabel,
                    nextAvailableSlot,
                    distance: distance !== null ? Number(distance.toFixed(1)) : null,
                    distanceText: distance !== null ? `${distance.toFixed(1)} km away` : 'N/A',
                    deliveryCharges: deliveryCharges
                        ? {
                            fixedPrice: deliveryCharges.fixedPrice,
                            fixedDistance: deliveryCharges.fixedDistance,
                            pricePerKM: deliveryCharges.pricePerKM,
                            freeDeliveryThreshold: deliveryCharges.freeDeliveryThreshold,
                            fastDeliveryExtra: deliveryCharges.fastDeliveryExtra,
                            isRapidAvailable: deliveryCharges.isRapidAvailable,
                            isCodAvailable: deliveryCharges.isCodAvailable
                        }
                        : {
                            fixedPrice: 40,
                            fixedDistance: 5,
                            pricePerKM: 10,
                            freeDeliveryThreshold: 500,
                            fastDeliveryExtra: 25,
                            isRapidAvailable: true,
                            isCodAvailable: true
                        }
                },
                inventorySummary: {
                    totalTestsCount: tests.length,
                    totalPackagesCount: packages.length,
                    startingTestPrice: minTestPrice === Infinity ? 0 : minTestPrice,
                    startingPackagePrice: minPackagePrice === Infinity ? 0 : minPackagePrice,
                    startingPrice: startingPrice === Infinity ? 0 : startingPrice
                },
                tests,
                packages,
                recentReviews
            }
        });
    } catch (error) {
        console.error('getPublicLabFullDetails Error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = { 
    getStandardCatalogTests,searchStandardTests, getStandardPackages, searchStandardPackages,getFemaleStandardPackages,getFemaleStandardTests,getSearchSuggestions,getLabSuggestions,
    getLabs, getLabDetails,getLabInventoryTests,searchLabInventoryTests,getLabInventoryPackages,searchLabInventoryPackages,
    
    getLabSlots, getLabDeliveryCharges,
    bookLabTest, uploadPrescriptionFlow, 
    getMyBookings, getBookingDetails ,
    checkoutLabBooking,getUniqueMainCategories,
    getLabsByMasterTest, getLabsByMasterPackage,
    getMasterTestDetails, getMasterPackageDetails,
    cancelBooking, confirmPrescriptionBooking,verifyLabPayment, rateLabOrder ,getPaginatedReviews,updateReviewByOrderId, updateReviewByVendorId,getReviewByOrderId,
    getAvailableCoupons,validateLabCoupon, getLabSlots,getPreparationGuide,suggestPersonalizedPackage,getTestSuggestions,getWomenSpecialTests,getWomenCategories,getWomenTestsByCategory,
    
    // Prescription Flow
    scanLabPrescription,searchMasterTestsForPrescription,
    createLabPrescriptionRequest,
    cancelLabPrescriptionRequest,
    getUserLabPrescriptionRequests,
    getUserLabPrescriptionRequestDetails,
    payAndConfirmLabRequest,
    verifyLabPrescriptionPayment,
    retryLabPayment,getAllCategories,getTestsByCategory,getBodyPartsList,getTestsByBodyPart,
       getMainCategories, getTestsByMainCategory ,searchAllTestsAndPackages,
    getAllUserLabTests,getAllUserLabPackages,getPublicNearbyLabs,getPublicLabFullDetails
};