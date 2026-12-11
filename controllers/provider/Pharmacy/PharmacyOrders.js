// /provider/Pharmacy/PharmacyOrders.js
const PharmacyBooking = require('../../../models/PharmacyBooking');
const Driver = require('../../../models/Driver');
const PharmacyPrescriptionRequest = require("../../../models/PharmacyPrescriptionRequest");
const mongoose = require('mongoose');
const Medicine = require('../../../models/Medicine');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { createRazorpayQRCode, fetchRazorpayQRCode } = require('../../../utils/razorpay');
const moment = require('moment');
const Wallet = require('../../../models/Wallet');
const HsnMaster = require('../../../models/HsnMaster'); 
const MedicineInventory = require('../../../models/MedicineInventory');
const { sendPushNotification } = require('../../../utils/notification');

// 🔢 Helper: Indian Currency Number to Words Converter
const numberToWordsIndian = (num) => {
    if (!num || isNaN(num) || num <= 0) return "RUPEES ZERO ONLY";
    const a = ['', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '];
    const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

    const inWords = (n) => {
        if (n === 0) return '';
        let str = '';
        if (n >= 10000000) { str += inWords(Math.floor(n / 10000000)) + 'Crore '; n %= 10000000; }
        if (n >= 100000) { str += inWords(Math.floor(n / 100000)) + 'Lakh '; n %= 100000; }
        if (n >= 1000) { str += inWords(Math.floor(n / 1000)) + 'Thousand '; n %= 1000; }
        if (n >= 100) { str += inWords(Math.floor(n / 100)) + 'Hundred '; n %= 100; }
        if (n > 0) {
            if (n < 20) str += a[n];
            else str += b[Math.floor(n / 10)] + ' ' + a[n % 10];
        }
        return str;
    };

    const rupees = Math.floor(num);
    const paise = Math.round((num - rupees) * 100);
    let result = 'RUPEES ' + inWords(rupees).trim();
    if (paise > 0) result += ' AND ' + inWords(paise).trim() + ' PAISE';
    return (result + ' ONLY').toUpperCase();
};


// NEW: GET PHARMACY DASHBOARD STATS
// Endpoint: GET /provider/pharmacy/orders/dashboard-stats

const getPharmacyDashboardStats = async (req, res) => {
    try {
        const pharmacyId = req.user.id;

        const stats = await PharmacyBooking.aggregate([
            { $match: { pharmacyId: new mongoose.Types.ObjectId(pharmacyId) } },
            {
                $group: {
                    _id: null,
                    pendingRequests: { $sum: { $cond: [{ $in: ["$status", ["Placed", "Pending"]] }, 1, 0] } },
                    priorityRequests: { 
                        $sum: { 
                            $cond: [
                                { 
                                    $and: [
                                        { $in: ["$status", ["Placed", "Pending"]] }, 
                                        { $gt: ["$billSummary.rapidDeliveryCharge", 0] }
                                    ] 
                                }, 
                                1, 
                                0
                            ] 
                        } 
                    },
                    activeOrders: { $sum: { $cond: [{ $in: ["$status", ["Packed", "Shipped", "Accepted", "OutForDelivery"]] }, 1, 0] } },
                    completedOrders: { $sum: { $cond: [{ $in: ["$status", ["Delivered", "Completed"]] }, 1, 0] } },
                    totalEarnings: { $sum: { $cond: [{ $in: ["$status", ["Delivered", "Completed"]] }, "$billSummary.totalAmount", 0] } },
                    
                    // 🚨 2. NEW: Pending Returns Badge Counter
                    pendingReturns: { $sum: { $cond: [{ $eq: ["$returnDetails.status", "Requested"] }, 1, 0] } }
                }
            }
        ]);

        const wallet = await Wallet.findOne({ vendorId: pharmacyId });

        const result = stats[0] || {
            pendingRequests: 0,
            priorityRequests: 0,
            activeOrders: 0,
            completedOrders: 0,
            totalEarnings: 0,
            pendingReturns: 0
        };

        res.json({
            success: true,
            data: {
                pendingRequests: result.pendingRequests,
                priorityRequests: result.priorityRequests,
                activeOrders: result.activeOrders,
                completedOrders: result.completedOrders,
                totalEarnings: result.totalEarnings,
                walletBalance: wallet?.balance || 0,
                pendingReturns: result.pendingReturns 
            }
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 1. GET NORMAL PHARMACY ORDERS (Excludes Rapid & Excludes Prescription Orders)
// Endpoint: GET /provider/pharmacy/orders/list
// =========================================================================
const getPharmacyOrders = async (req, res) => {
    try {
        const { status, returnStatus, page = 1, limit = 20 } = req.query; 
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        // 🌟 STRICT QUERY: Rapid aur Prescription (Rx) dono orders ko filter out kar diya gaya hai
        let matchQuery = { 
            pharmacyId: new mongoose.Types.ObjectId(req.user.id),
            isRapid: { $ne: true },               // 👈 Excludes Rapid Express orders
            orderType: { $ne: 'Prescription' }     // 👈 Excludes Rx Prescription orders (Only General Orders)
        };
        
        if (status) matchQuery.status = status;

        if (returnStatus) {
            if (returnStatus === 'All') {
                matchQuery['returnDetails.status'] = { $ne: 'None' };
            } else {
                matchQuery['returnDetails.status'] = returnStatus;
            }
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        // Sorting: Active orders top par, Delivered orders sabse last mein
        const pipeline = [
            { $match: matchQuery },
            {
                $addFields: {
                    deliveryPriority: {
                        $cond: {
                            if: { $in: ["$status", ["Delivered", "Completed"]] },
                            then: 1, // 1 = Delivered (Pushed to bottom)
                            else: 0  // 0 = Active/Placed/Packed/Shipped (Top)
                        }
                    }
                }
            },
            {
                $sort: {
                    deliveryPriority: 1, // Active orders pehle, Delivered sabse last mein
                    createdAt: -1        // Newest orders pehle
                }
            },
            { $skip: skip },
            { $limit: limitVal }
        ];

        let orders = await PharmacyBooking.aggregate(pipeline);
        orders = await PharmacyBooking.populate(orders, [
            { path: 'userId', select: 'name phone' },
            { path: 'driverId', select: 'name phone vehicleNumber' }
        ]);

        const trimmedOrders = orders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            orderType: order.orderType || 'General',
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            isRapid: false,
            customer: {
                id: order.userId?._id || null,
                name: order.userId?.name || order.address?.name || "Customer",
                phone: order.userId?.phone || order.address?.phone || ""
            },
            timing: {
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime || "Standard Delivery (3 Hours)"
            },
            deliveryCity: order.address?.city || "",
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            totalAmount: order.billSummary?.totalAmount || 0,
            itemsCount: order.items?.length || 0,
            itemsSummary: (order.items || []).map(i => ({
                name: i.name,
                quantity: i.quantity,
                price: i.price
            })),
            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber
            } : null,
            createdAt: order.createdAt,
            isReturnRequested: order.returnDetails && order.returnDetails.status === 'Requested'
        }));

        res.json({ 
            success: true, 
            total,
            count: trimmedOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: trimmedOrders 
        });
    } catch (error) { 
        console.error("getPharmacyOrders Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// =========================================================================
// 2. GET RAPID ORDERS (Active on Top, Delivered at the Bottom)
// Endpoint: GET /provider/pharmacy/orders/rapid-list
// =========================================================================
const getPharmacyRapidOrders = async (req, res) => {
    try {
        const { orderType, status, returnStatus, page = 1, limit = 20 } = req.query; 
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        let matchQuery = { 
            pharmacyId: new mongoose.Types.ObjectId(req.user.id),
            isRapid: true // Strictly Rapid Orders
        };
        
        if (orderType) matchQuery.orderType = orderType;
        if (status) matchQuery.status = status;

        if (returnStatus) {
            if (returnStatus === 'All') {
                matchQuery['returnDetails.status'] = { $ne: 'None' };
            } else {
                matchQuery['returnDetails.status'] = returnStatus;
            }
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        // 🌟 AGGREGATION: Active Rapid Orders Top par, Delivered Rapid Orders Sabse Last mein
        const pipeline = [
            { $match: matchQuery },
            {
                $addFields: {
                    deliveryPriority: {
                        $cond: {
                            if: { $in: ["$status", ["Delivered", "Completed"]] },
                            then: 1, // 1 = Delivered (Pushed to bottom)
                            else: 0  // 0 = Active/Pending Rapid Orders (Top)
                        }
                    }
                }
            },
            {
                $sort: {
                    deliveryPriority: 1, // Active orders pehle, Delivered orders sabse last
                    createdAt: -1        // Latest orders pehle
                }
            },
            { $skip: skip },
            { $limit: limitVal }
        ];

        let rapidOrders = await PharmacyBooking.aggregate(pipeline);
        rapidOrders = await PharmacyBooking.populate(rapidOrders, [
            { path: 'userId', select: 'name phone' },
            { path: 'driverId', select: 'name phone vehicleNumber' }
        ]);

        const trimmedRapidOrders = rapidOrders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            orderType: order.orderType || 'General',
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            isRapid: true,
            isRapidOrder: true,
            customer: {
                id: order.userId?._id || null,
                name: order.userId?.name || order.address?.name || "Customer",
                phone: order.userId?.phone || order.address?.phone || ""
            },
            timing: {
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime || "Immediate (1 Hour Express)"
            },
            deliveryCity: order.address?.city || "",
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            totalAmount: order.billSummary?.totalAmount || 0,
            rapidCharge: order.billSummary?.rapidDeliveryCharge || 0,
            itemsCount: order.items?.length || 0,
            itemsSummary: (order.items || []).map(i => ({
                name: i.name,
                quantity: i.quantity,
                price: i.price
            })),
            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber
            } : null,
            createdAt: order.createdAt,
            isReturnRequested: order.returnDetails && order.returnDetails.status === 'Requested'
        }));

        res.json({ 
            success: true, 
            total,
            count: trimmedRapidOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: trimmedRapidOrders 
        });
    } catch (error) { 
        console.error("getPharmacyRapidOrders Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// =========================================================================
// GET COMPLETE PHARMACY ORDER DETAILS (Vendor View)
// Endpoint: GET /provider/pharmacy/orders/details/:orderId
// =========================================================================
const getPharmacyOrderDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const query = {
            pharmacyId,
            $or: [
                { _id: isObjectId ? new mongoose.Types.ObjectId(orderId) : new mongoose.Types.ObjectId() },
                { orderId: String(orderId).trim() }
            ]
        };

        const order = await PharmacyBooking.findOne(query)
            .populate('userId', 'name phone email profilePic gender age dob')
            .populate('driverId', 'name phone vehicleNumber vehicleType profilePic status location')
            .populate({
                path: 'items.comboOfferId',
                select: 'campaignDisplayName buyQty getFreeQty'
            })
            .lean();

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Order details not found or unauthorized access."
            });
        }

        res.json({
            success: true,
            data: {
                _id: order._id,
                orderId: order.orderId,
                orderType: order.orderType || 'General',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                isRapid: order.isRapid || false,
                collectionType: order.collectionType,
                appointmentDate: order.appointmentDate,
                appointmentTime: order.appointmentTime,
                deliveryOTP: order.deliveryOTP || null,
                anyIntruction: order.anyIntruction || "", // 👈 Pharmacist can read customer note

                customer: order.userId ? {
                    id: order.userId._id,
                    name: order.userId.name,
                    phone: order.userId.phone,
                    email: order.userId.email,
                    gender: order.userId.gender,
                    age: order.userId.age || null
                } : null,

                deliveryAddress: order.address,
                billSummary: order.billSummary,
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,
                paymentDetails: order.paymentDetails,

                itemsCount: order.items?.length || 0,
                items: order.items,
                prescriptionImages: order.prescriptionImages || [],

                assignedDriver: order.driverId ? {
                    id: order.driverId._id,
                    name: order.driverId.name,
                    phone: order.driverId.phone,
                    vehicleNumber: order.driverId.vehicleNumber,
                    vehicleType: order.driverId.vehicleType,
                    status: order.driverId.status,
                    currentLocation: order.driverId.location || { lat: 0, lng: 0 }
                } : null,

                returnDetails: order.returnDetails || null,

                timestamps: {
                    createdAt: order.createdAt,
                    updatedAt: order.updatedAt,
                    startedAt: order.startedAt || null,
                    arrivedAt: order.arrivedAt || null,
                    deliveredAt: order.deliveredAt || null
                }
            }
        });
    } catch (error) {
        console.error("getPharmacyOrderDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// 2. GET AVAILABLE DRIVERS (Figma: Assign Delivery Boy list)
// Endpoint: GET /provider/pharmacy/orders/available-drivers
const getAvailableDrivers = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        // Sirf wahi drivers jo is pharmacy se linked hain aur 'Available' hain
        const drivers = await Driver.find({
            vendorId: pharmacyId,
            status: 'Available'
        }).select('name phone profilePic status vehicleNumber vehicleType');

        res.json({ success: true, data: drivers });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// =========================================================================
// 3. MANUAL ASSIGN DRIVER (Strict Unique Booking Match)
// Endpoint: POST /provider/pharmacy/orders/assign-manual
// =========================================================================
const assignDriverManual = async (req, res) => {
    try {
        const { orderId, driverId } = req.body;
        const pharmacyId = req.user.id;

        if (!orderId || !driverId) {
            return res.status(400).json({ success: false, message: "orderId and driverId are required." });
        }
        
        const driver = await Driver.findById(driverId);
        if (!driver || driver.status !== 'Available') {
            return res.status(400).json({ success: false, message: "Driver is no longer available" });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);
        const now = new Date();

        // 1. Direct PharmacyBooking search
        let booking = await PharmacyBooking.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                { orderId: String(orderId).trim() }
            ]
        });

        // 2. Agar frontend ne prescription ticket ID bheja ho, toh strictly ISI ticket ki booking dhoondein
        if (!booking) {
            const PharmacyPrescriptionRequest = mongoose.models.PharmacyPrescriptionRequest || require('../../../models/PharmacyPrescriptionRequest');
            const rxReq = await PharmacyPrescriptionRequest.findOne({
                pharmacyId,
                $or: [
                    ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                    { requestId: String(orderId).trim() }
                ]
            });

            if (rxReq) {
                if (rxReq.bookingId) {
                    booking = await PharmacyBooking.findById(rxReq.bookingId);
                }
                if (!booking && rxReq.prescriptionImage) {
                    // Strict match by exact prescription file
                    booking = await PharmacyBooking.findOne({
                        pharmacyId,
                        prescriptionFile: rxReq.prescriptionImage
                    });
                }
            }
        }

        if (!booking) {
            return res.status(404).json({ 
                success: false, 
                message: `Order booking not found for ID: '${orderId}'.` 
            });
        }

        // 🌟 Assign Driver to the EXACT PharmacyBooking document
        booking.driverId = driverId;
        booking.deliveryStatus = 'Assigned';
        booking.status = 'Shipped';
        booking.assignedAt = now;
        await booking.save();

        // Driver ko Busy mark karein
        await Driver.findByIdAndUpdate(driverId, { $set: { status: 'Busy' } });

        // Driver ko push notification
        try {
            await sendPushNotification(
                driverId,
                'driver',
                "New Delivery Assigned! 📦",
                `You have been assigned to deliver Prescription Order #${booking.orderId}.`,
                { orderId: booking._id.toString(), type: 'delivery_assigned' }
            );
        } catch (e) {}

        res.json({ 
            success: true, 
            message: "Driver assigned successfully to order!", 
            data: booking 
        });

    } catch (error) { 
        console.error("assignDriverManual Error:", error);
        res.status(500).json({ success: false, message: error.message }); 
    }
};
// 4. AUTO-ASSIGN LOGIC (Background Process)
const triggerAutoAssignment = async (orderId) => {
    const order = await PharmacyBooking.findById(orderId);
    if (!order || order.deliveryStatus !== 'PendingAssignment') return;

    const nextDriver = await Driver.findOne({
        vendorId: order.pharmacyId,
        status: 'Available',
        _id: { $nin: order.rejectedBy }
    });

    if (nextDriver) {
        order.driverId = nextDriver._id;
        order.deliveryStatus = 'Assigned';
        order.assignedAt = new Date();
        await order.save();

        // 2 Minute Timer
        setTimeout(async () => {
            const checkOrder = await PharmacyBooking.findById(orderId);
            // 🚨 Check lagaya gaya hai ki agar driver ne abhi tak accept nahi kiya aur reassign nahi hua
            if (checkOrder && checkOrder.deliveryStatus === 'Assigned' && String(checkOrder.driverId) === String(nextDriver._id)) {
                checkOrder.rejectedBy.push(checkOrder.driverId);
                checkOrder.driverId = null;
                checkOrder.deliveryStatus = 'PendingAssignment';
                await checkOrder.save();
                triggerAutoAssignment(orderId); 
            }
        }, 120000); 
    }
};

// 5. REASSIGN DRIVER (Jab tak driver accept na kare)
// Endpoint: POST /provider/pharmacy/orders/reassign
const reassignDriverManual = async (req, res) => {
    try {
        const { orderId, newDriverId, isReturnReassignment = false } = req.body;
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findById(orderId);
        if (!order) return res.status(404).json({ message: "Order not found" });

        const newDriver = await Driver.findById(newDriverId);
        if (!newDriver || newDriver.status !== 'Available') {
            return res.status(400).json({ message: "New driver is not available" });
        }

        // --- CASE A: REASSIGN FOR RETURN PICKUP ---
        if (isReturnReassignment || (order.returnDetails && order.returnDetails.status === 'Approved')) {
            if (order.returnDetails.pickupStatus === 'PickedUp' || order.returnDetails.pickupStatus === 'DeliveredToStore') {
                return res.status(400).json({ message: "Cannot reassign. Parcel is already collected by current driver." });
            }

            if (order.returnDetails.pickupDriverId) {
                await Driver.findByIdAndUpdate(order.returnDetails.pickupDriverId, { status: 'Available' });
            }

            order.returnDetails.pickupDriverId = newDriverId;
            order.returnDetails.pickupStatus = 'Assigned';
            await order.save();

            await Driver.findByIdAndUpdate(newDriverId, { status: 'Busy' });

            await sendPushNotification(newDriverId, 'driver', "Reassigned Return Pickup!", `You are now assigned to collect return for Order #${order.orderId}.`);

            return res.json({ success: true, message: "Return pickup reassigned to new driver successfully!", data: order });
        }

        // --- CASE B: REASSIGN FOR NORMAL DELIVERY ---
        const restrictedStatuses = ['Accepted', 'PickedUp', 'OutForDelivery', 'Delivered'];
        if (restrictedStatuses.includes(order.deliveryStatus)) {
            return res.status(400).json({ 
                message: `Cannot reassign. Order is already ${order.deliveryStatus} by the current driver.` 
            });
        }

        if (order.driverId) {
            await Driver.findByIdAndUpdate(order.driverId, { status: 'Available' });
            if (!order.rejectedBy.includes(order.driverId)) {
                order.rejectedBy.push(order.driverId);
            }
        }

        order.driverId = newDriverId;
        order.deliveryStatus = 'Assigned';
        order.assignedAt = new Date();
        await order.save();

        await Driver.findByIdAndUpdate(newDriverId, { status: 'Busy' });

        res.json({ 
            success: true, 
            message: "Order reassigned to new driver successfully", 
            data: order 
        });

    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};

// =========================================================================
// 1. UPDATE ORDER STATUS & AUTO-FREE DRIVER
// Endpoint: PATCH /provider/pharmacy/orders/status/:orderId
// =========================================================================
const updateOrderStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { status, deliveryStatus } = req.body;
        const pharmacyId = req.user.id;

        // Coordinate dynamic checks
        const isObjectId = mongoose.Types.ObjectId.isValid(orderId.trim());
        const query = { pharmacyId };

        if (isObjectId) {
            query._id = orderId.trim();
        } else {
            query.orderId = orderId.trim();
        }

        const order = await PharmacyBooking.findOne(query);
        if (!order) {
            return res.status(400).json({ 
                success: false, 
                message: `Order not found or unauthorized to update status for order: '${orderId}'` 
            });
        }

        // Support both 'Completed' and 'Delivered' (Schema Enum normalization)
        let normalizedStatus = status;
        if (normalizedStatus === 'Completed') {
            normalizedStatus = 'Delivered';
        }

        if (normalizedStatus) order.status = normalizedStatus;
        if (deliveryStatus) order.deliveryStatus = deliveryStatus;

        // 🌟 1. Check if Order is Delivered / Completed
        const isDelivered = order.status === 'Delivered' || order.deliveryStatus === 'Delivered';

        // 🌟 2. Check Cancellation (User OR Driver)
        const isCancelled = order.status === 'Cancelled' || 
                            order.deliveryStatus === 'CancelledByDriver' || 
                            order.deliveryStatus === 'CancelledByUser' || 
                            order.deliveryStatus === 'UserRefused';

        if (isDelivered) {
            order.status = 'Delivered';
            order.deliveryStatus = 'Delivered';
            if (!order.deliveredAt) order.deliveredAt = new Date();
        }

        // 🌟 3. FREE THE DRIVER: Jab order Delivered ya Cancel (User/Driver kisi se bhi) ho jaye
        if ((isDelivered || isCancelled) && order.driverId) {
            await Driver.findByIdAndUpdate(
                order.driverId,
                { $set: { status: 'Available' } } // 👈 Driver ab free ho jayega
            );
            console.log(`[DRIVER SYNC]: Driver ${order.driverId} successfully freed and marked 'Available' for Order #${order.orderId}`);
        }

        // Save order changes
        await order.save();

        res.json({
            success: true,
            message: `Order status successfully updated to '${order.status}' and driver freed.`,
            data: order
        });
    } catch (error) {
        console.error("updateOrderStatus Error:", error);
        res.status(500).json({ 
            success: false, 
            message: error.message 
        });
    }
};

////////////////////////////////////////////
////// ai prescription requests ////////////
////////////////////////////////////////////

// 1. GET PENDING REQUESTS FOR CURRENT PHARMACY 
const getProviderPrescriptionRequests = async (req, res) => {
    try {
        const pharmacyId = req.user.id; // Logged-in pharmacist/pharmacy
        const { status } = req.query; // Filter option (e.g., 'Pending Review', 'Reviewing', etc.)

        let query = { pharmacyId };
        if (status) {
            query.status = status;
        }

        const requests = await PharmacyPrescriptionRequest.find(query)
            .populate('userId', 'name phone email')
            .sort({ createdAt: -1 });

        res.json({
            success: true,
            count: requests.length,
            data: requests
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET SPECIFIC PRESCRIPTION REQUEST DETAILS (Strict Unique Match)
// Endpoint: GET /provider/pharmacy/orders/prescription-request/details/:requestId
// =========================================================================
const getProviderPrescriptionRequestDetails = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;

        if (!requestId) {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const isObjectId = mongoose.isValidObjectId(requestId);

        // 1. Dhoondhein prescription request
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(requestId) }] : []),
                { requestId: String(requestId).trim() }
            ]
        })
        .populate('userId', 'name phone email gender age')
        .lean();

        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found or unauthorized." });
        }

        // 🌟 FIX: STRICT MATCHING - Sirf ISI specific prescription slip se linked booking dhoondein
        let linkedBooking = null;

        if (request.bookingId) {
            linkedBooking = await PharmacyBooking.findById(request.bookingId)
                .select('_id orderId status deliveryStatus deliveryOTP driverId')
                .populate('driverId', 'name phone username vehicleNumber vehicleType profilePic status')
                .lean();
        }

        // Fallback: Exact prescriptionFile match (Never match by generic userId!)
        if (!linkedBooking && request.prescriptionImage) {
            linkedBooking = await PharmacyBooking.findOne({
                pharmacyId,
                prescriptionFile: request.prescriptionImage // 👈 Strict Unique Slip Match
            })
            .select('_id orderId status deliveryStatus deliveryOTP driverId')
            .populate('driverId', 'name phone username vehicleNumber vehicleType profilePic status')
            .lean();
        }

        // Driver resolve karein
        let assignedDriver = null;
        if (linkedBooking?.driverId && typeof linkedBooking.driverId === 'object') {
            assignedDriver = linkedBooking.driverId;
        }

        const isDriverAssigned = Boolean(assignedDriver);

        const responseData = {
            ...request,
            _id: request._id,
            mongoId: request._id,
            requestId: request.requestId,

            // Linked Real Booking Details
            bookingId: linkedBooking?._id || null,
            bookingMongoId: linkedBooking?._id || null,
            bookingOrderId: linkedBooking?.orderId || null,
            deliveryStatus: linkedBooking?.deliveryStatus || (isDriverAssigned ? "Assigned" : "PendingAssignment"),
            deliveryOTP: linkedBooking?.deliveryOTP || null,

            // 🌟 Button Flags (Ab naye order par apne aap true nahi hoga!)
            isDriverAssigned: isDriverAssigned,
            canAssignDriver: !isDriverAssigned && request.status === 'Paid',

            // 🌟 Driver Details (Sirf tabhi aayega jab sach mein assign hua ho)
            driver: assignedDriver ? {
                id: assignedDriver._id,
                name: assignedDriver.name,
                phone: assignedDriver.phone,
                email: assignedDriver.username || assignedDriver.email || "N/A",
                vehicleNumber: assignedDriver.vehicleNumber || "N/A",
                vehicleType: assignedDriver.vehicleType || "Bike",
                profilePic: assignedDriver.profilePic || null,
                status: assignedDriver.status
            } : null
        };

        res.status(200).json({
            success: true,
            data: responseData
        });

    } catch (error) {
        console.error("getProviderPrescriptionRequestDetails Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// 3. START REVIEW (Supports both Mongo _id and Custom Ticket requestId)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/start-review/:requestId
// =========================================================================
const startPrescriptionReview = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 FIX: Dhoondhein chahe frontend ne MongoDB _id bheji ho ya String 'REQ-...'
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ 
                success: false, 
                message: "Prescription request not found or unauthorized access." 
            });
        }

        // Status transition to 'Reviewing'
        if (request.status === 'Pending Review') {
            request.status = 'Reviewing';
            await request.save();
        }

        res.status(200).json({
            success: true,
            message: "Prescription review started successfully",
            data: request
        });
    } catch (error) {
        console.error("startPrescriptionReview Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// SUBMIT PHARMACIST REVIEW & GENERATE BILL (Dual ID Matching)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/review/:requestId
// =========================================================================
const submitPharmacistReview = async (req, res) => {
    try {
        const { requestId } = req.params;
        const pharmacyId = req.user.id;
        const { items, deliveryCharge } = req.body; 

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 Dual ID matching (_id or requestId)
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ 
                success: false, 
                message: "Review request not found or unauthorized to bill this prescription." 
            });
        }

        if (request.status !== 'Pending Review' && request.status !== 'Reviewing') {
            return res.status(400).json({ 
                success: false, 
                message: `Cannot generate bill. Current status is already '${request.status}'.` 
            });
        }

        let parsedItems = [];
        if (typeof items === 'string') {
            try { parsedItems = JSON.parse(items); } catch(e) { parsedItems = []; }
        } else if (Array.isArray(items)) {
            parsedItems = items;
        }

        if (parsedItems.length === 0) {
            return res.status(400).json({ success: false, message: "Please provide valid billed medicine items." });
        }

        let itemTotal = 0;
        let taxableTotal = 0;
        let cgstTotal = 0;
        let sgstTotal = 0;
        const verifiedItems = [];

        for (const item of parsedItems) {
            const qty = Number(item.quantity || 1);
            const subtotal = Number(item.pricePerUnit || 0) * qty;
            itemTotal += subtotal;

            let verifiedMrp = Number(item.mrp || 0);
            let verifiedHsn = null;

            if (mongoose.isValidObjectId(item.medicineId)) {
                const inventory = await MedicineInventory.findOne({
                    pharmacyId: request.pharmacyId,
                    medicineId: item.medicineId
                }).select('mrp hsn_number').lean();

                if (inventory) {
                    if (!verifiedMrp) verifiedMrp = Number(inventory.mrp || 0);
                    if (inventory.hsn_number) verifiedHsn = inventory.hsn_number;
                }
            }

            let cgstPercent = 0;
            let sgstPercent = 0;
            if (verifiedHsn && verifiedHsn.trim() !== "" && verifiedHsn.toUpperCase() !== "N/A") {
                const hsnConfig = await HsnMaster.findOne({ hsnCode: verifiedHsn.trim(), isActive: true });
                if (hsnConfig) {
                    const totalGst = Number(hsnConfig.totalGstPercent || 0);
                    cgstPercent = totalGst / 2;
                    sgstPercent = totalGst / 2;
                }
            }

            const totalGstPercent = cgstPercent + sgstPercent;
            const itemTaxableAmount = subtotal / (1 + (totalGstPercent / 100));
            const itemCgstAmount = itemTaxableAmount * (cgstPercent / 100);
            const itemSgstAmount = itemTaxableAmount * (sgstPercent / 100);

            taxableTotal += isNaN(itemTaxableAmount) ? 0 : itemTaxableAmount;
            cgstTotal += isNaN(itemCgstAmount) ? 0 : itemCgstAmount;
            sgstTotal += isNaN(itemSgstAmount) ? 0 : itemSgstAmount;

            verifiedItems.push({
                medicineId: mongoose.isValidObjectId(item.medicineId) ? item.medicineId : null,
                name: item.name,
                mrp: verifiedMrp,
                pricePerUnit: Number(item.pricePerUnit || 0),
                quantity: qty,
                totalPrice: subtotal,
                hsn_number: verifiedHsn || "",
                taxableAmount: Number((itemTaxableAmount || 0).toFixed(2)),
                cgstPercent,
                sgstPercent,
                cgstAmount: Number((itemCgstAmount || 0).toFixed(2)),
                sgstAmount: Number((itemSgstAmount || 0).toFixed(2))
            });
        }

        const totalAmount = itemTotal + Number(deliveryCharge || 0);

        request.verifiedBill = {
            items: verifiedItems,
            itemTotal,
            taxableTotal: Number((taxableTotal || 0).toFixed(2)),
            cgstTotal: Number((cgstTotal || 0).toFixed(2)),       
            sgstTotal: Number((sgstTotal || 0).toFixed(2)),       
            deliveryCharge: Number(deliveryCharge || 0),
            totalAmount: Math.round(totalAmount)
        };
        request.status = 'Bill Generated';
        await request.save();

        try {
            await sendPushNotification(
                request.userId,
                'user',
                "🧾 Prescription Verified & Bill Ready!",
                `Pharmacist has generated a bill of ₹${Math.round(totalAmount)} for your prescription #${request.requestId}. Tap to complete payment.`,
                { requestId: request._id.toString(), type: 'prescription_bill_generated' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Invoice successfully generated and sent to client.",
            data: request
        });
    } catch (error) {
        console.error("submitPharmacistReview Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};
// =========================================================================
// REJECT PRESCRIPTION REQUEST (Dual ID Matching)
// Endpoint: POST /provider/pharmacy/orders/prescription-request/reject/:requestId
// =========================================================================
const rejectPrescriptionRequest = async (req, res) => {
    try {
        const { requestId } = req.params;
        const { reason } = req.body;
        const pharmacyId = req.user.id;

        if (!requestId || String(requestId).trim() === '') {
            return res.status(400).json({ success: false, message: "Request ID parameter is required." });
        }

        const cleanId = String(requestId).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        // 🌟 Dual ID matching (_id or requestId)
        const request = await PharmacyPrescriptionRequest.findOne({
            pharmacyId,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { requestId: cleanId }
            ]
        });

        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found or unauthorized." });
        }

        if (request.status === 'Paid') {
            return res.status(400).json({ 
                success: false, 
                message: "Action Blocked: This prescription request is already paid and converted to an active order." 
            });
        }

        request.status = 'Rejected';
        request.rejectReason = reason || "Prescription verification failed or medicines out of stock.";
        await request.save();

        try {
            await sendPushNotification(
                request.userId,
                'user',
                "❌ Prescription Request Rejected",
                `Your prescription request #${request.requestId} was rejected. Reason: ${request.rejectReason}`,
                { requestId: request._id.toString(), type: 'prescription_rejected' }
            );
        } catch (e) {}

        res.status(200).json({
            success: true,
            message: "Prescription request has been rejected successfully.",
            rejectReason: request.rejectReason,
            data: request
        });
    } catch (error) {
        console.error("rejectPrescriptionRequest Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};





// =========================================================================
// 1. SCREENSHOT 1: GET UNASSIGNED ORDERS & FLEET TABS (Pharmacy Fleet Screen)
// Endpoint: GET /provider/pharmacy/orders/unassigned-orders?tab=assign_delivery&page=1&limit=20&search=...
// =========================================================================
const getUnassignedDriverOrders = async (req, res) => {
    try {
        const pharmacyId = new mongoose.Types.ObjectId(req.user.id || req.user._id);
        const { tab = 'assign_delivery', search = '', page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.max(1, parseInt(limit) || 20);
        const skip = (pageNum - 1) * limitNum;

        // Orders eligible for driver assignment (No driver assigned yet, Home Delivery, Not Cancelled/Delivered/Unpaid Pending)
        const unassignedOrderQuery = {
            pharmacyId,
            driverId: null,
            collectionType: 'Home Delivery',
            status: { $in: ['Placed', 'Packed', 'Shipped'] },
            deliveryStatus: { $in: ['PendingAssignment', null] }
        };

        if (search && search.trim() !== '') {
            const cleanSearch = search.trim();
            unassignedOrderQuery.$or = [
                { orderId: { $regex: cleanSearch, $options: 'i' } },
                { 'address.name': { $regex: cleanSearch, $options: 'i' } },
                { 'address.phone': { $regex: cleanSearch, $options: 'i' } }
            ];
        }

        // Parallel Tab Counters (For Screenshot 1 top 3 tabs)
        const [assignDeliveryCount, assignedDriversCount, unassignedDriversCount] = await Promise.all([
            PharmacyBooking.countDocuments({
                pharmacyId,
                driverId: null,
                collectionType: 'Home Delivery',
                status: { $in: ['Placed', 'Packed', 'Shipped'] },
                deliveryStatus: { $in: ['PendingAssignment', null] }
            }),
            Driver.countDocuments({ vendorId: pharmacyId, vendorType: 'Pharmacy', isActive: true, status: 'Busy' }),
            Driver.countDocuments({ vendorId: pharmacyId, vendorType: 'Pharmacy', isActive: true, status: 'Available' })
        ]);

        const tabCounts = {
            assignDeliveryCount,
            assignedDriversCount,
            unassignedDriversCount
        };

        // TAB B: ASSIGNED DRIVERS (Busy drivers)
        if (tab === 'assigned_drivers') {
            const assignedDrivers = await Driver.find({
                vendorId: pharmacyId,
                vendorType: 'Pharmacy',
                isActive: true,
                status: 'Busy'
            })
                .select('-token -aadhaarNumber -password -__v')
                .sort({ updatedAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean();

            const enriched = await Promise.all(assignedDrivers.map(async (drv) => {
                const activeOrder = await PharmacyBooking.findOne({
                    pharmacyId,
                    driverId: drv._id,
                    status: { $nin: ['Cancelled'] }
                })
                    .select('orderId status deliveryStatus address userId billSummary createdAt')
                    .populate('userId', 'name phone')
                    .sort({ updatedAt: -1 })
                    .lean();

                return {
                    ...drv,
                    currentActiveOrder: activeOrder || null
                };
            }));

            return res.status(200).json({
                success: true,
                tab,
                tabCounts,
                total: assignedDriversCount,
                currentPage: pageNum,
                totalPages: Math.ceil(assignedDriversCount / limitNum) || 1,
                data: enriched
            });
        }

        // TAB C: UNASSIGNED DRIVERS (Available / Standby drivers)
        if (tab === 'unassigned_drivers') {
            const freeDrivers = await Driver.find({
                vendorId: pharmacyId,
                vendorType: 'Pharmacy',
                isActive: true,
                status: 'Available'
            })
                .select('-token -aadhaarNumber -password -__v')
                .sort({ updatedAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean();

            return res.status(200).json({
                success: true,
                tab,
                tabCounts,
                total: unassignedDriversCount,
                currentPage: pageNum,
                totalPages: Math.ceil(unassignedDriversCount / limitNum) || 1,
                data: freeDrivers
            });
        }

        // TAB A (Default): ASSIGN DELIVERY (Orders without driver)
        const [total, orders] = await Promise.all([
            PharmacyBooking.countDocuments(unassignedOrderQuery),
            PharmacyBooking.find(unassignedOrderQuery)
                .populate('userId', 'name phone email')
                .sort({ isRapid: -1, createdAt: -1 }) // Rapid orders prioritized on top
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const formattedOrders = orders.map(order => {
            const addr = order.address || {};
            const customerName = (addr.name && String(addr.name).trim()) || order.userId?.name || "Customer";
            const customerPhone = (addr.phone && String(addr.phone).trim()) || order.userId?.phone || "N/A";
            const formattedAddress = [
                addr.houseNo,
                addr.address,
                addr.sector,
                addr.landmark,
                addr.city,
                addr.state,
                addr.pincode
            ].filter(v => v && String(v).trim() !== '').join(', ');

            return {
                _id: order._id,
                orderId: order.orderId,
                displayOrderId: `#${order.orderId}`,
                orderType: order.orderType || 'General',
                isRapid: Boolean(order.isRapid),
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                customerName,
                phone: customerPhone,
                deliveryAddress: formattedAddress || "Address not provided",
                addressDetails: addr,
                totalAmount: Number(order.billSummary?.totalAmount || 0),
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,
                itemsCount: order.items?.length || 0,
                createdAt: order.createdAt,
                formattedDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm A'),
                canAssign: true
            };
        });

        return res.status(200).json({
            success: true,
            tab,
            tabCounts,
            total,
            count: formattedOrders.length,
            currentPage: pageNum,
            totalPages: Math.ceil(total / limitNum) || 1,
            data: formattedOrders
        });

    } catch (error) {
        console.error("getUnassignedDriverOrders Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. SCREENSHOT 2: TRACK ALL PHARMACY DRIVERS + STATS CARDS
// Endpoint: GET /provider/pharmacy/orders/track-drivers
// =========================================================================
const trackPharmacyDrivers = async (req, res) => {
    try {
        const pharmacyId = new mongoose.Types.ObjectId(req.user.id || req.user._id);

        const drivers = await Driver.find({ vendorId: pharmacyId, isActive: true })
            .select('-token -aadhaarNumber -password -__v')
            .sort({ status: -1, updatedAt: -1 })
            .lean();

        const totalActiveDrivers = drivers.length;
        const availableDrivers = drivers.filter(d => d.status === 'Available').length;
        const busyDrivers = drivers.filter(d => d.status === 'Busy').length;

        const driversTrackingData = await Promise.all(drivers.map(async (driver) => {
            // 1. Pehle active non-delivered, non-cancelled order dhoondein
            let currentActiveOrder = await PharmacyBooking.findOne({
                pharmacyId,
                driverId: driver._id,
                status: { $nin: ['Delivered', 'Cancelled'] },
                deliveryStatus: { $nin: ['Delivered', 'CancelledByDriver', 'CancelledByUser'] }
            })
                .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v')
                .populate('userId', 'name phone')
                .sort({ assignedAt: -1, updatedAt: -1 })
                .lean();

            // 2. Fallback: Agar driver Busy hai aur active order nahi mila, toh latest assigned order dikhayein
            if (!currentActiveOrder && driver.status === 'Busy') {
                currentActiveOrder = await PharmacyBooking.findOne({
                    pharmacyId,
                    driverId: driver._id
                })
                    .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v')
                    .populate('userId', 'name phone')
                    .sort({ assignedAt: -1, updatedAt: -1 })
                    .lean();
            }

            let assignmentStatusLabel = "Standing By";
            if (currentActiveOrder) {
                if (currentActiveOrder.status === 'Delivered' || currentActiveOrder.deliveryStatus === 'Delivered') {
                    assignmentStatusLabel = "Delivered";
                } else if (['OutForDelivery', 'PickedUp'].includes(currentActiveOrder.deliveryStatus)) {
                    assignmentStatusLabel = "In Transit";
                } else if (currentActiveOrder.deliveryStatus === 'ReachedLocation') {
                    assignmentStatusLabel = "Reached Location";
                } else {
                    assignmentStatusLabel = currentActiveOrder.deliveryStatus || "Assigned";
                }
            }

            return {
                ...driver,
                currentActiveOrder: currentActiveOrder || null,
                currentOrderSummary: currentActiveOrder ? {
                    orderMongoId: currentActiveOrder._id,
                    orderId: currentActiveOrder.orderId,
                    customerName: currentActiveOrder.userId?.name || currentActiveOrder.address?.name || "Customer",
                    status: currentActiveOrder.status,
                    deliveryStatus: currentActiveOrder.deliveryStatus,
                    assignmentLabel: assignmentStatusLabel
                } : {
                    orderMongoId: null,
                    orderId: null,
                    customerName: null,
                    status: null,
                    deliveryStatus: null,
                    assignmentLabel: "Standing By"
                }
            };
        }));

        return res.status(200).json({
            success: true,
            stats: {
                totalActiveDrivers,
                availableDrivers,
                busyDrivers
            },
            count: driversTrackingData.length,
            data: driversTrackingData
        });

    } catch (error) {
        console.error("trackPharmacyDrivers Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 3. SCREENSHOT 3: VIEW & TRACK MODAL DETAILS (Live Driver Tracker)
// Endpoint: GET /provider/pharmacy/orders/track-driver/:driverId?orderId=...
// =========================================================================
const getDriverLiveTrackDetails = async (req, res) => {
    try {
        const { driverId } = req.params;
        const { orderId } = req.query;
        const pharmacyId = new mongoose.Types.ObjectId(req.user.id || req.user._id);

        if (!mongoose.isValidObjectId(driverId)) {
            return res.status(400).json({ success: false, message: "Invalid driverId format." });
        }

        const driver = await Driver.findOne({ _id: driverId, vendorId: pharmacyId })
            .select('-token -aadhaarNumber -password -__v')
            .lean();

        if (!driver) {
            return res.status(404).json({ success: false, message: "Driver not found or unauthorized." });
        }

        // Order lookup: agar specific ?orderId diya hai toh wo, warna active / latest assigned order
        let order = null;
        if (orderId) {
            const isObjId = mongoose.isValidObjectId(orderId);
            order = await PharmacyBooking.findOne({
                pharmacyId,
                driverId: driver._id,
                $or: [
                    ...(isObjId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                    { orderId: String(orderId).trim() }
                ]
            })
                .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v')
                .populate('userId', 'name phone email')
                .lean();
        }

        if (!order) {
            // Try active order first
            order = await PharmacyBooking.findOne({
                pharmacyId,
                driverId: driver._id,
                status: { $nin: ['Delivered', 'Cancelled'] },
                deliveryStatus: { $nin: ['Delivered', 'CancelledByDriver', 'CancelledByUser'] }
            })
                .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v')
                .populate('userId', 'name phone email')
                .sort({ assignedAt: -1, updatedAt: -1 })
                .lean();
        }

        if (!order) {
            // Fallback to most recent order handled by this driver
            order = await PharmacyBooking.findOne({
                pharmacyId,
                driverId: driver._id
            })
                .select('-deliveryOTP -paymentDetails.razorpaySignature -paymentDetails.razorpayOrderId -rejectedBy -__v')
                .populate('userId', 'name phone email')
                .sort({ assignedAt: -1, updatedAt: -1 })
                .lean();
        }

        if (!order) {
            return res.status(200).json({
                success: true,
                hasOrder: false,
                data: {
                    driver: {
                        id: driver._id,
                        name: driver.name,
                        phone: driver.phone,
                        vehicleNumber: driver.vehicleNumber || "N/A",
                        vehicleType: driver.vehicleType || "Bike",
                        profilePic: driver.profilePic || null,
                        status: driver.status,
                        badgeStatus: driver.status === 'Available' ? 'AVAILABLE' : 'STANDING BY',
                        currentLocation: driver.location || { lat: 0, lng: 0 }
                    },
                    routeStatusTimeline: [],
                    orderSpecifications: null,
                    recipientDetails: null,
                    reassignControl: {
                        canReassign: false,
                        warningMessage: "No order currently assigned to this driver."
                    }
                }
            });
        }

        // Determine Driver Badge Status & Timeline Progression
        const dStatus = order.deliveryStatus || 'PendingAssignment';
        const oStatus = order.status || 'Placed';

        const isDelivered = oStatus === 'Delivered' || dStatus === 'Delivered';
        const isReached = isDelivered || dStatus === 'ReachedLocation';
        const isInTransit = isReached || ['PickedUp', 'OutForDelivery'].includes(dStatus) || oStatus === 'Shipped';
        const isAssignedAccepted = isInTransit || ['Assigned', 'Accepted'].includes(dStatus) || Boolean(order.driverId);

        let badgeStatus = "ASSIGNED";
        if (isDelivered) badgeStatus = "IN TRANSIT"; // Or "DELIVERED" as per status
        else if (isInTransit) badgeStatus = "IN TRANSIT";
        else if (driver.status === 'Available') badgeStatus = "AVAILABLE";

        const fmtTime = (dt) => (dt ? moment(dt).format('hh:mm A') : null);

        // Exact 5-Step Route Status Timeline (Matches Screenshot 3)
        const routeStatusTimeline = [
            {
                step: 1,
                key: "PENDING_ASSIGNMENT",
                title: "Pending Assignment",
                description: "Awaiting allocation of a standby delivery driver.",
                timestamp: order.createdAt || null,
                formattedTime: fmtTime(order.createdAt),
                isCompleted: true,
                isCurrent: !isAssignedAccepted
            },
            {
                step: 2,
                key: "ASSIGNED_AND_ACCEPTED",
                title: "Assigned & Accepted",
                description: "Driver assigned and route accepted for pickup.",
                timestamp: order.assignedAt || (isAssignedAccepted ? order.updatedAt : null),
                formattedTime: fmtTime(order.assignedAt || (isAssignedAccepted ? order.updatedAt : null)),
                isCompleted: isAssignedAccepted,
                isCurrent: isAssignedAccepted && !isInTransit
            },
            {
                step: 3,
                key: "PICKED_UP_AND_IN_TRANSIT",
                title: "Picked Up & In Transit",
                description: "Package picked up from pharmacy, currently on the road.",
                timestamp: order.startedAt || null,
                formattedTime: fmtTime(order.startedAt),
                isCompleted: isInTransit,
                isCurrent: isInTransit && !isReached
            },
            {
                step: 4,
                key: "REACHED_LOCATION",
                title: "Reached Location",
                description: "Driver arrived at the customer destination coordinates.",
                timestamp: order.arrivedAt || null,
                formattedTime: fmtTime(order.arrivedAt),
                isCompleted: isReached,
                isCurrent: isReached && !isDelivered
            },
            {
                step: 5,
                key: "DELIVERED",
                title: "Delivered",
                description: "Handoff finished, payment collected, and documentation closed.",
                timestamp: order.deliveredAt || null,
                formattedTime: fmtTime(order.deliveredAt),
                isCompleted: isDelivered,
                isCurrent: isDelivered
            }
        ];

        // Reassign Guard (Matches Screenshot 3 Yellow Banner)
        const restrictedStatuses = ['Accepted', 'PickedUp', 'OutForDelivery', 'ReachedLocation', 'Delivered'];
        const canReassign = !restrictedStatuses.includes(dStatus) && !isDelivered && oStatus !== 'Cancelled';
        let warningMessage = "";
        if (!canReassign) {
            warningMessage = isDelivered
                ? "The order is on the way / delivered, you can't reassign the driver."
                : "The order is on the way, you can't reassign the driver.";
        }

        // Order Specifications & Recipient Details
        const addr = order.address || {};
        const fullAddressLine1 = [addr.houseNo, addr.sector, addr.landmark].filter(Boolean).join(', ');
        const fullAddressLine2 = [addr.city, addr.state].filter(Boolean).join(', ') + (addr.pincode ? ` - ${addr.pincode}` : '');
        const fullAddress = [fullAddressLine1, fullAddressLine2, addr.country].filter(Boolean).join(', ');

        return res.status(200).json({
            success: true,
            hasOrder: true,
            data: {
                driver: {
                    id: driver._id,
                    name: driver.name,
                    phone: driver.phone,
                    vehicleNumber: driver.vehicleNumber || "N/A",
                    vehicleType: driver.vehicleType || "Bike",
                    profilePic: driver.profilePic || null,
                    status: driver.status,
                    badgeStatus,
                    currentLocation: driver.location || { lat: 0, lng: 0 }
                },
                routeStatusTimeline,
                orderSpecifications: {
                    orderMongoId: order._id,
                    orderId: order.orderId,
                    formattedOrderId: `#${order.orderId}`,
                    customerName: order.userId?.name || addr.name || "Customer",
                    createdAt: order.createdAt,
                    formattedCreatedDate: moment(order.createdAt).format('M/D/YYYY'),
                    totalBillAmount: Number(order.billSummary?.totalAmount || 0),
                    databaseStatus: String(order.status || 'PLACED').toUpperCase(),
                    deliveryStatus: order.deliveryStatus,
                    paymentMethod: order.paymentMethod,
                    paymentStatus: order.paymentStatus
                },
                recipientDetails: {
                    name: addr.name || order.userId?.name || "Customer",
                    addressType: String(addr.addressType || 'HOME').toUpperCase(),
                    phone: addr.phone || order.userId?.phone || "N/A",
                    addressLine1: fullAddressLine1,
                    addressLine2: fullAddressLine2,
                    country: String(addr.country || 'INDIA').toUpperCase(),
                    fullAddress: fullAddress || "Address not available"
                },
                reassignControl: {
                    canReassign,
                    warningMessage
                }
            }
        });

    } catch (error) {
        console.error("getDriverLiveTrackDetails Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 🧾 2. PHARMACY: GET INVOICE DETAILS (JSON)
// Endpoint: GET /provider/pharmacy/orders/invoice/:orderId
// =========================================================================
const getPharmacyOrderInvoiceDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id || req.user._id;

        const invoiceData = await buildPharmacyInvoiceData(orderId, { pharmacyId });
        if (!invoiceData) {
            return res.status(404).json({ success: false, message: "Order details not found." });
        }

        delete invoiceData.sellerPharmacy._signatureLocalPath;
        invoiceData.downloadUrl = `/provider/pharmacy/orders/invoice/download/${invoiceData.orderId}`;

        return res.status(200).json({
            success: true,
            message: "Invoice data fetched successfully matching GST receipt.",
            data: invoiceData
        });
    } catch (error) {
        console.error("getPharmacyOrderInvoiceDetails Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};



// =====================================================================================
// ================ pharmacy returns and replacements ====================================
// =====================================================================================
// REVIEW RETURN / REPLACEMENT REQUEST (Pharmacist Action)
// Endpoint: PUT /provider/pharmacy/orders/return-action/:orderId
const handleReturnRequestAction = async (req, res) => {
    try {
        const { orderId } = req.params;
        const { action, rejectionReason } = req.body; // action: 'Approved' | 'Rejected'
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found for this order." });
        }

        if (action === 'Approved') {
            // 🛡️ DOUBLE RESTOCK FIX: Stock is NOT added here! It is only added when physical parcel is verified at store in 'confirmStoreReturnReceipt'
            order.returnDetails.status = 'Approved';
            order.returnDetails.resolvedAt = new Date();
            order.status = order.returnDetails.requestType === 'Return' ? 'Cancelled' : 'Shipped';
            order.paymentStatus = order.returnDetails.requestType === 'Return' ? 'Refund-Initiated' : order.paymentStatus;
            await order.save();

            return res.json({
                success: true,
                message: `Return request approved. Assign a driver to pick up the package from customer.`,
                data: order.returnDetails
            });
        } 
        
        if (action === 'Rejected') {
            if (!rejectionReason || rejectionReason.trim() === "") {
                return res.status(400).json({ success: false, message: "Rejection reason is required." });
            }

            order.returnDetails.status = 'Rejected';
            order.returnDetails.rejectionReason = rejectionReason.trim();
            order.returnDetails.resolvedAt = new Date();
            await order.save();

            return res.json({
                success: true,
                message: "Return request rejected.",
                data: order.returnDetails
            });
        }

        return res.status(400).json({ success: false, message: "Invalid action. Choose 'Approved' or 'Rejected'." });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 1. APPROVE RETURN & ASSIGN PICKUP DRIVER (In One Step)
// Endpoint: POST /provider/pharmacy/orders/return/assign-driver
const approveReturnAndAssignDriver = async (req, res) => {
    try {
        const { orderId, driverId } = req.body;
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found." });
        }

        const driver = await Driver.findById(driverId);
        if (!driver || driver.status !== 'Available') {
            return res.status(400).json({ success: false, message: "Selected driver is not available." });
        }

        const generatedReturnOTP = Math.floor(1000 + Math.random() * 9000).toString();

        order.returnDetails.status = 'Approved';
        order.returnDetails.pickupDriverId = driverId;
        order.returnDetails.pickupStatus = 'Assigned';
        order.returnDetails.returnOTP = generatedReturnOTP;
        order.returnDetails.resolvedAt = new Date();
        await order.save();

        await Driver.findByIdAndUpdate(driverId, { status: 'Busy' });

        // 🚨 1. Notify Driver
        await sendPushNotification(
            driverId,
            'driver',
            "New Return Pickup Task Assigned!",
            `You have been assigned to pick up return package for Order #${order.orderId}.`,
            { orderId: order._id.toString(), type: 'return_pickup_task' }
        );

        // 🚨 2. Notify Patient with Return OTP
        await sendPushNotification(
            order.userId,
            'user',
            "Return Request Approved!",
            `Your return request is approved. Pickup driver ${driver.name} is on the way. Share OTP ${generatedReturnOTP} upon collection.`,
            { orderId: order._id.toString(), returnOTP: generatedReturnOTP, type: 'return_approved' }
        );

        res.json({
            success: true,
            message: "Return request approved, pickup driver assigned, and OTP sent to customer!",
            data: {
                orderId: order.orderId,
                returnStatus: order.returnDetails.status,
                pickupStatus: order.returnDetails.pickupStatus,
                assignedDriver: { id: driver._id, name: driver.name, phone: driver.phone }
            }
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. REJECT RETURN REQUEST
// Endpoint: POST /provider/pharmacy/orders/return/reject
const rejectReturnRequest = async (req, res) => {
    try {
        const { orderId, rejectionReason } = req.body;
        const pharmacyId = req.user.id;

        if (!rejectionReason || rejectionReason.trim() === "") {
            return res.status(400).json({ success: false, message: "Rejection reason is required." });
        }

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'Requested') {
            return res.status(400).json({ success: false, message: "No active pending return request found." });
        }

        order.returnDetails.status = 'Rejected';
        order.returnDetails.rejectionReason = rejectionReason.trim();
        order.returnDetails.resolvedAt = new Date();
        await order.save();

        res.json({
            success: true,
            message: "Return request rejected.",
            data: order.returnDetails
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// FINAL PHARMACIST STORE VERIFICATION & RESTOCK ACTION
// endpoint: POST /provider/pharmacy/orders/return/confirm-store-receipt
const confirmStoreReturnReceipt = async (req, res) => {
    try {
        const { orderId, decision, remarks, rejectionReason } = req.body; 
        const pharmacyId = req.user.id;

        const order = await PharmacyBooking.findOne({
            $or: [{ _id: mongoose.isValidObjectId(orderId) ? orderId : new mongoose.Types.ObjectId() }, { orderId }],
            pharmacyId
        });

        if (!order || !order.returnDetails || order.returnDetails.status !== 'CollectedByDriver') {
            return res.status(400).json({ 
                success: false, 
                message: "Order parcel must be physically collected by driver before final store verification." 
            });
        }

        // =========================================================================
        // CASE 1: RETURN APPROVED (Restores stock & queues Admin Refund)
        // =========================================================================
        if (decision === 'Approve_And_Restock') {
            for (const item of order.items) {
                if (!item.medicineId) continue;
                await MedicineInventory.findOneAndUpdate(
                    { pharmacyId, medicineId: item.medicineId },
                    { 
                        $inc: { stock_quantity: Number(item.quantity || 1) }, 
                        $set: { is_available: true } 
                    }
                );
            }

            order.returnDetails.status = 'Completed';
            order.returnDetails.pickupStatus = 'DeliveredToStore';
            order.returnDetails.vendorVerificationNote = remarks || "Package verified and accepted at store.";
            order.returnDetails.storeReceivedAt = new Date();
            order.status = 'Cancelled';
            
            // Queue for Admin Razorpay Payout
            order.paymentStatus = order.paymentMethod === 'Online' ? 'Refund-Initiated' : 'Refunded';
            await order.save();

            // Notify Customer
            try {
                await sendPushNotification(
                    order.userId,
                    'user',
                    "Return Verified & Refund Processed!",
                    `Your return for Order #${order.orderId} was verified at store. Refund of ₹${order.billSummary.totalAmount} has been initiated.`,
                    { orderId: order._id.toString(), type: 'return_completed' }
                );
            } catch (e) {}

            return res.json({
                success: true,
                message: "Return confirmed! Stock restored to inventory and refund sent to Admin queue.",
                data: order
            });
        }

        // =========================================================================
        // CASE 2: REPLACEMENT APPROVED (Deducts fresh stock & generates new Delivery OTP)
        // =========================================================================
        if (decision === 'Approve_And_Replace') {
            for (const item of order.items) {
                if (!item.medicineId) continue;
                const inv = await MedicineInventory.findOne({ 
                    pharmacyId, 
                    medicineId: item.medicineId,
                    is_available: true,
                    stock_quantity: { $gte: Number(item.quantity || 1) }
                });

                if (!inv) {
                    return res.status(400).json({
                        success: false,
                        message: `Cannot process Replacement: '${item.name}' is OUT OF STOCK. Please choose 'Approve_And_Restock' (Return & Refund) instead.`
                    });
                }
            }

            // Deduct replacement stock atomically
            for (const item of order.items) {
                if (!item.medicineId) continue;
                await MedicineInventory.findOneAndUpdate(
                    { pharmacyId, medicineId: item.medicineId },
                    { $inc: { stock_quantity: -Number(item.quantity || 1) } }
                );
            }

            const freshDeliveryOTP = Math.floor(1000 + Math.random() * 9000).toString();

            order.returnDetails.status = 'Completed';
            order.returnDetails.pickupStatus = 'DeliveredToStore';
            order.returnDetails.vendorVerificationNote = remarks || "Replacement product packed and ready for dispatch.";
            order.returnDetails.storeReceivedAt = new Date();
            
            order.status = 'Packed'; 
            order.deliveryStatus = 'PendingAssignment';
            order.deliveryOTP = freshDeliveryOTP;
            order.driverId = null; 
            await order.save();

            // Notify Customer
            try {
                await sendPushNotification(
                    order.userId,
                    'user',
                    "Replacement Dispatched!",
                    `Fresh replacement package packed for Order #${order.orderId}. Delivery OTP: ${freshDeliveryOTP}.`,
                    { orderId: order._id.toString(), otp: freshDeliveryOTP, type: 'replacement_packed' }
                );
            } catch (e) {}

            return res.json({
                success: true,
                message: "Replacement confirmed & stock deducted! Fresh Delivery OTP generated. Please assign a driver.",
                data: {
                    orderId: order.orderId,
                    status: order.status,
                    deliveryStatus: order.deliveryStatus,
                    newDeliveryOTP: order.deliveryOTP
                }
            });
        }

        // =========================================================================
        // CASE 3: STORE REJECTION (Damaged / Tampered product)
        // =========================================================================
        if (decision === 'Reject_Damaged') {
            if (!rejectionReason) {
                return res.status(400).json({ success: false, message: "Rejection reason is required." });
            }

            order.returnDetails.status = 'Rejected';
            order.returnDetails.rejectionReason = rejectionReason;
            order.returnDetails.storeReceivedAt = new Date();
            await order.save();

            return res.json({
                success: true,
                message: "Return parcel rejected at store desk.",
                data: order
            });
        }

        return res.status(400).json({ success: false, message: "Invalid decision option." });

    } catch (error) {
        console.error("Confirm Store Return Receipt Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET CANCELLED AND RETURNED/REPLACEMENT ORDERS FOR PHARMACY VENDOR
// Endpoint: GET /provider/pharmacy/orders/cancelled-and-returned?page=1&limit=20
// =========================================================================
const getCancelAndReturnOrders = async (req, res) => {
    try {
        const { type, page = 1, limit = 20 } = req.query; // type: 'Cancelled' | 'Return' | 'Replacement' | 'All'
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const limitVal = parseInt(limit);

        const pharmacyObjectId = new mongoose.Types.ObjectId(req.user.id);

        // 🌟 Base Filter: Cancelled orders (By User OR Driver) YA Return/Replacement wale orders
        let matchQuery = {
            pharmacyId: pharmacyObjectId,
            $or: [
                { status: 'Cancelled' },
                { deliveryStatus: 'CancelledByDriver' },
                { deliveryStatus: 'CancelledByUser' }, // 👈 User cancellation support added
                { 'returnDetails.status': { $nin: ['None', null] } }
            ]
        };

        // Optional filter agar vendor sirf Cancelled ya sirf Return dekhna chahe
        if (type === 'Cancelled') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                $or: [
                    { status: 'Cancelled' },
                    { deliveryStatus: 'CancelledByDriver' },
                    { deliveryStatus: 'CancelledByUser' } // 👈 User cancellation support added
                ]
            };
        } else if (type === 'Return') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                'returnDetails.status': { $nin: ['None', null] },
                'returnDetails.requestType': 'Return'
            };
        } else if (type === 'Replacement') {
            matchQuery = {
                pharmacyId: pharmacyObjectId,
                'returnDetails.status': { $nin: ['None', null] },
                'returnDetails.requestType': 'Replacement'
            };
        }

        const total = await PharmacyBooking.countDocuments(matchQuery);

        const orders = await PharmacyBooking.find(matchQuery)
            .populate('userId', 'name phone email')
            .populate('driverId', 'name phone vehicleNumber')
            .populate('returnDetails.pickupDriverId', 'name phone vehicleNumber')
            .sort({ updatedAt: -1 }) // Latest activity pehle
            .skip(skip)
            .limit(limitVal)
            .lean();

        const formattedOrders = orders.map(order => {
            const isCancelled = order.status === 'Cancelled' || 
                                order.deliveryStatus === 'CancelledByDriver' || 
                                order.deliveryStatus === 'CancelledByUser';
            const isReturnOrReplacement = order.returnDetails && order.returnDetails.status !== 'None';

            // 🌟 Identify whether it was cancelled by Customer or Driver
            let cancelledBySource = "Customer";
            if (order.deliveryStatus === 'CancelledByDriver') {
                cancelledBySource = "Driver";
            } else if (order.deliveryStatus === 'CancelledByUser') {
                cancelledBySource = "Customer";
            }

            return {
                _id: order._id,
                orderId: order.orderId,
                orderType: order.orderType || 'General',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                isRapid: Boolean(order.isRapid),
                
                // Flag to identify ticket type in Vendor UI
                category: isCancelled && !isReturnOrReplacement 
                    ? `Cancelled Order (${cancelledBySource})` 
                    : (order.returnDetails?.requestType || 'Return/Replacement'),

                customer: {
                    id: order.userId?._id || null,
                    name: order.userId?.name || order.address?.name || "Customer",
                    phone: order.userId?.phone || order.address?.phone || ""
                },

                deliveryCity: order.address?.city || "",

                // 🌟 Accurate Cancellation Info for Vendor UI
                isCancelled: isCancelled,
                cancelledBy: isCancelled ? cancelledBySource : null, // 'Customer' | 'Driver'
                cancelReason: order.cancelReason || (cancelledBySource === 'Driver' ? "Cancelled by driver" : "Cancelled by customer"),
                cancellationFeeApplied: order.billSummary?.cancellationFeeApplied || 0,

                // 🌟 Return / Replacement Info
                isReturn: isReturnOrReplacement,
                returnDetails: isReturnOrReplacement ? {
                    requestType: order.returnDetails.requestType || 'Return',
                    status: order.returnDetails.status, // 'Requested', 'Approved', 'CollectedByDriver', 'Completed', 'Rejected'
                    reason: order.returnDetails.reason || "",
                    userComments: order.returnDetails.userComments || "",
                    proofImages: order.returnDetails.proofImages || [],
                    refundAmount: order.returnDetails.refundAmount || 0,
                    rejectionReason: order.returnDetails.rejectionReason || null,
                    requestedAt: order.returnDetails.requestedAt || null,
                    pickupDriver: order.returnDetails.pickupDriverId ? {
                        id: order.returnDetails.pickupDriverId._id,
                        name: order.returnDetails.pickupDriverId.name,
                        phone: order.returnDetails.pickupDriverId.phone
                    } : null
                } : null,

                // Financials
                totalAmount: order.billSummary?.totalAmount || 0,
                paymentMethod: order.paymentMethod,
                paymentStatus: order.paymentStatus,

                // Items Overview
                itemsCount: order.items?.length || 0,
                itemsSummary: (order.items || []).map(i => ({
                    name: i.name,
                    quantity: i.quantity,
                    price: i.price
                })),

                updatedAt: order.updatedAt,
                formattedDate: moment(order.updatedAt).format('DD MMM YYYY, hh:mm A')
            };
        });

        res.status(200).json({
            success: true,
            total,
            count: formattedOrders.length,
            currentPage: parseInt(page),
            totalPages: Math.ceil(total / limitVal),
            data: formattedOrders
        });

    } catch (error) {
        console.error("getCancelAndReturnOrders Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


///////////////////////////////////////////////////////////////
/////////// Pharmacy Direct Order Creation Logic //////////////
///////////////////////////////////////////////////////////////


// =========================================================================
// 🧮 HELPER: DEDICATED BILL CALCULATION FOR PHARMACY DIRECT ORDERS
// (Allows Chemist to manually enter ANY custom delivery charge)
// =========================================================================
const calculateDirectPharmacyBillHelper = async (medicines = [], manualDeliveryCharge = 0) => {
    let rawItemTotalWithoutPromo = 0;
    let itemTotal = 0;
    let taxableTotal = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;

    const processedItems = [];

    for (const item of medicines) {
        const rawPrice = item.price ?? item.vendor_price ?? 0;
        const pricePerUnit = (!isNaN(Number(rawPrice)) && rawPrice !== null && rawPrice !== "") ? Number(rawPrice) : 0;

        const rawQty = item.quantity ?? 1;
        const orderedQty = (!isNaN(Number(rawQty)) && rawQty !== null && rawQty !== "") ? Math.max(1, Number(rawQty)) : 1;

        const rawMrp = item.mrp ?? pricePerUnit;
        const lineItemMrp = (!isNaN(Number(rawMrp)) && rawMrp !== null && rawMrp !== "") ? Number(rawMrp) : pricePerUnit;

        const lineItemTotal = pricePerUnit * orderedQty;
        const lineOriginalTotal = lineItemMrp * orderedQty;

        itemTotal += lineItemTotal;
        rawItemTotalWithoutPromo += lineOriginalTotal;

        // Dynamic HSN & GST Lookup
        const hsn = item.hsn_number && item.hsn_number.trim() !== "" ? item.hsn_number.trim() : "30049099";
        let cgstPercent = 6;
        let sgstPercent = 6;

        if (hsn) {
            const hsnConfig = await HsnMaster.findOne({ hsnCode: hsn, isActive: true });
            if (hsnConfig) {
                const totalGst = Number(hsnConfig.totalGstPercent || 12);
                cgstPercent = totalGst / 2;
                sgstPercent = totalGst / 2;
            }
        }

        const totalGstPercent = cgstPercent + sgstPercent;
        const lineTaxable = lineItemTotal / (1 + (totalGstPercent / 100));
        const lineCgst = lineTaxable * (cgstPercent / 100);
        const lineSgst = lineTaxable * (sgstPercent / 100);

        taxableTotal += isNaN(lineTaxable) ? 0 : lineTaxable;
        cgstTotal += isNaN(lineCgst) ? 0 : lineCgst;
        sgstTotal += isNaN(lineSgst) ? 0 : lineSgst;

        processedItems.push({
            medicineId: item.medicineId || null,
            name: item.name || "Medicine",
            mrp: lineItemMrp,
            price: pricePerUnit,
            quantity: orderedQty,
            duration: item.duration || "Full Course",
            hsn_number: hsn,
            taxableAmount: Number((lineTaxable || 0).toFixed(2)),
            cgstPercent,
            sgstPercent,
            cgstAmount: Number((lineCgst || 0).toFixed(2)),
            sgstAmount: Number((lineSgst || 0).toFixed(2)),
            isReturnAllowed: Boolean(item.isReturnAllowed),
            isReplacementAllowed: Boolean(item.isReplacementAllowed)
        });
    }

    // 🚨 Pharmacy can freely enter ANY delivery charge (0, 30, 75, 120, etc.)
    const parsedDeliveryCharge = (!isNaN(Number(manualDeliveryCharge)) && manualDeliveryCharge !== null) 
        ? Math.max(0, Number(manualDeliveryCharge)) 
        : 0;

    const grandTotal = Math.round(itemTotal + parsedDeliveryCharge);
    const comboSavings = Math.max(0, Math.round(rawItemTotalWithoutPromo - itemTotal));

    return {
        processedItems,
        billSummary: {
            itemTotal: Math.round(itemTotal),
            originalItemTotal: Math.round(rawItemTotalWithoutPromo),
            comboSavings,
            deliveryCharge: parsedDeliveryCharge,
            rapidDeliveryCharge: 0,
            slotCharge: 0,
            couponDiscount: 0,
            taxableTotal: Number((taxableTotal || 0).toFixed(2)),
            cgstTotal: Number((cgstTotal || 0).toFixed(2)),
            sgstTotal: Number((sgstTotal || 0).toFixed(2)),
            totalAmount: grandTotal
        }
    };
};

// =========================================================================
// 1. PHARMACY DIRECT ORDER CREATION (Conditional Placement: COD vs Online)
// Endpoint: POST /provider/pharmacy/orders/create-direct
// =========================================================================
const pharmacyCreateOrder = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        const {
            customerName,
            customerEmail,
            customerPhone,
            address,
            medicines,
            driverId,
            deliveryCharge = 0, // Chemist manually enters any custom charge
            paymentMethod = 'Online', // 'Online' ya 'COD'
            collectionType = 'Home Delivery',
            anyInstruction = "",
            appointmentDate,
            appointmentTime
        } = req.body;

        // 1. Validations
        if (!customerName || !customerPhone) {
            return res.status(400).json({
                success: false,
                message: "Customer name and customer phone number are required."
            });
        }

        let parsedAddress = {};
        if (collectionType === 'Home Delivery') {
            if (typeof address === 'string') {
                try { parsedAddress = JSON.parse(address); } catch (e) { parsedAddress = { houseNo: address }; }
            } else if (typeof address === 'object' && address !== null) {
                parsedAddress = address;
            }

            if (!parsedAddress.houseNo && !parsedAddress.address && !parsedAddress.city) {
                return res.status(400).json({
                    success: false,
                    message: "Complete delivery address is required for Home Delivery."
                });
            }
            if (!parsedAddress.name) parsedAddress.name = customerName;
            if (!parsedAddress.phone) parsedAddress.phone = customerPhone;
        }

        // 2. Parse Medicines Payload
        let parsedMedicines = [];
        if (typeof medicines === 'string') {
            try { parsedMedicines = JSON.parse(medicines); } catch (e) { parsedMedicines = []; }
        } else if (Array.isArray(medicines)) {
            parsedMedicines = medicines;
        }

        if (!parsedMedicines || parsedMedicines.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please provide at least one medicine item in 'medicines' array."
            });
        }

        // 3. Resolve or Auto-Create User Account
        const User = require('../../../models/User');
        let customerUser = await User.findOne({
            $or: [
                { phone: customerPhone.trim() },
                ...(customerEmail ? [{ email: customerEmail.trim().toLowerCase() }] : [])
            ]
        });

        if (!customerUser) {
            customerUser = await User.create({
                name: customerName.trim(),
                phone: customerPhone.trim(),
                email: customerEmail ? customerEmail.trim().toLowerCase() : undefined,
                role: 'user',
                profileStatus: 'Approved',
                isUserRegistered: false
            });
        }

        // 4. Validate Driver (Agar chemist ne driver select kiya ho)
        let assignedDriver = null;
        if (driverId && collectionType === 'Home Delivery') {
            if (!mongoose.Types.ObjectId.isValid(driverId)) {
                return res.status(400).json({ success: false, message: "Invalid driver ID format." });
            }
            assignedDriver = await Driver.findOne({
                _id: driverId,
                vendorId: pharmacyId,
                vendorType: 'Pharmacy'
            });

            if (!assignedDriver) {
                return res.status(404).json({ success: false, message: "Driver not found or does not belong to your store." });
            }
            if (assignedDriver.status === 'Offline') {
                return res.status(400).json({ success: false, message: "Selected driver is currently Offline." });
            }
        }

        // 5. Check Inventory Availability (Without premature deduction for Online)
        const preparedItemsForCalc = [];

        for (const item of parsedMedicines) {
            const requestedQty = Math.max(1, Number(item.quantity || 1));
            let targetInventory = null;

            if (item.inventoryId && mongoose.isValidObjectId(item.inventoryId)) {
                targetInventory = await MedicineInventory.findOne({
                    _id: item.inventoryId,
                    pharmacyId,
                    is_available: true
                }).populate('medicineId');
            } else if (item.medicineId && mongoose.isValidObjectId(item.medicineId)) {
                targetInventory = await MedicineInventory.findOne({
                    medicineId: item.medicineId,
                    pharmacyId,
                    is_available: true,
                    stock_quantity: { $gte: requestedQty }
                }).populate('medicineId').sort({ expiry_date: 1 });
            } else if (item.name) {
                targetInventory = await MedicineInventory.findOne({
                    pharmacyId,
                    is_available: true,
                    stock_quantity: { $gte: requestedQty }
                }).populate({
                    path: 'medicineId',
                    match: { name: new RegExp(`^${item.name.trim()}$`, 'i') }
                }).sort({ expiry_date: 1 });
            }

            const unitPrice = item.price !== undefined ? Number(item.price) : Number(targetInventory?.vendor_price || 0);
            const lineItemMrp = item.mrp !== undefined ? Number(item.mrp) : Number(targetInventory?.mrp || unitPrice);

            if (unitPrice <= 0) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid unit price for medicine: '${item.name || "Item"}'. Must be greater than 0.`
                });
            }

            // Check if stock is sufficient
            if (targetInventory && targetInventory.stock_quantity < requestedQty) {
                return res.status(400).json({
                    success: false,
                    message: `Insufficient stock for '${targetInventory.medicineId?.name || item.name}'. Available: ${targetInventory.stock_quantity}.`
                });
            }

            preparedItemsForCalc.push({
                inventoryId: targetInventory?._id || null,
                medicineId: targetInventory?.medicineId?._id || (mongoose.isValidObjectId(item.medicineId) ? item.medicineId : null),
                name: item.name || targetInventory?.medicineId?.name || "Medicine",
                mrp: lineItemMrp,
                price: unitPrice,
                quantity: requestedQty,
                duration: item.duration || "Full Course",
                hsn_number: targetInventory?.hsn_number || item.hsn_number || "30049099",
                isReturnAllowed: targetInventory ? Boolean(targetInventory.isReturnAllowed) : false,
                isReplacementAllowed: targetInventory ? Boolean(targetInventory.isReplacementAllowed) : false
            });
        }

        // 6. Calculate Bill with Chemist's Custom Delivery Fee
        const { processedItems, billSummary } = await calculateDirectPharmacyBillHelper(preparedItemsForCalc, deliveryCharge);

        const customOrderId = `DW-DIR-${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
        const freshDeliveryOtp = Math.floor(1000 + Math.random() * 9000).toString();
        const grandTotal = billSummary.totalAmount;

        const isOnline = (paymentMethod === 'Online');

        // =========================================================================
        // CASE A: ONLINE PAYMENT (Order created in PENDING state with QR Code)
        // =========================================================================
        if (isOnline && grandTotal > 0) {
            // Generate Razorpay Dynamic UPI QR Code
            let qrResponse = null;
            try {
                qrResponse = await createRazorpayQRCode(
                    grandTotal,
                    customOrderId,
                    customerName,
                    { pharmacyId: String(pharmacyId), phone: customerPhone }
                );
            } catch (qrErr) {
                return res.status(500).json({
                    success: false,
                    message: "Failed to generate Razorpay QR Code: " + qrErr.message
                });
            }

            const qrData = {
                qrCodeId: qrResponse.id,
                qrImageUrl: qrResponse.image_url,
                paymentAmount: grandTotal,
                status: qrResponse.status || 'created',
                generatedAt: new Date()
            };

            // Order saved with Pending status (Not placed yet)
            const pendingOrder = await PharmacyBooking.create({
                userId: customerUser._id,
                pharmacyId,
                orderId: customOrderId,
                orderType: 'General',
                collectionType,
                appointmentDate: appointmentDate ? new Date(appointmentDate) : new Date(),
                appointmentTime: appointmentTime || (collectionType === 'Home Delivery' ? "Standard Delivery (3 Hours)" : "Self Pickup"),
                items: processedItems,
                address: parsedAddress,
                anyIntruction: anyInstruction.trim(),
                driverId: assignedDriver?._id || null,
                deliveryStatus: 'PendingAssignment', // Driver will not be assigned until paid
                status: 'Pending',                   // 👈 Order is PENDING until customer pays!
                deliveryOTP: freshDeliveryOtp,
                paymentMethod: 'Online',
                paymentStatus: 'Pending',            // 👈 Payment is PENDING
                billSummary,
                isDirectPharmacyCreated: true,
                createdByPharmacyId: pharmacyId,
                qrCodeDetails: qrData
            });

            return res.status(201).json({
                success: true,
                isPlaced: false,
                requiresPayment: true,
                message: "QR Code generated. Order will be PLACED once the customer scans and completes the payment.",
                orderId: pendingOrder.orderId,
                qrCode: {
                    qrCodeId: qrData.qrCodeId,
                    qrImageUrl: qrData.qrImageUrl,
                    amountPayable: grandTotal,
                    status: qrData.status
                },
                data: pendingOrder
            });
        }

        // =========================================================================
        // CASE B: COD PAYMENT (Order PLACED IMMEDIATELY + Stock Deducted)
        // =========================================================================
        // 1. Deduct Inventory Stock immediately
        for (const item of preparedItemsForCalc) {
            if (item.inventoryId) {
                await MedicineInventory.findOneAndUpdate(
                    { _id: item.inventoryId },
                    { $inc: { stock_quantity: -item.quantity } }
                );
                // Update availability flag
                const inv = await MedicineInventory.findById(item.inventoryId);
                if (inv && inv.stock_quantity <= 0) {
                    inv.is_available = false;
                    await inv.save();
                }
            }
        }

        // 2. Determine Initial Fulfillment Status
        const initialStatus = assignedDriver ? 'Shipped' : (collectionType === 'Self Pickup' ? 'Packed' : 'Placed');
        const initialDeliveryStatus = assignedDriver ? 'Assigned' : 'PendingAssignment';

        const placedOrder = await PharmacyBooking.create({
            userId: customerUser._id,
            pharmacyId,
            orderId: customOrderId,
            orderType: 'General',
            collectionType,
            appointmentDate: appointmentDate ? new Date(appointmentDate) : new Date(),
            appointmentTime: appointmentTime || (collectionType === 'Home Delivery' ? "Standard Delivery (3 Hours)" : "Self Pickup"),
            items: processedItems,
            address: parsedAddress,
            anyIntruction: anyInstruction.trim(),
            driverId: assignedDriver?._id || null,
            deliveryStatus: initialDeliveryStatus,
            status: initialStatus,               // 👈 Order is PLACED immediately for COD!
            deliveryOTP: freshDeliveryOtp,
            paymentMethod: 'COD',
            paymentStatus: 'Pending',
            billSummary,
            isDirectPharmacyCreated: true,
            createdByPharmacyId: pharmacyId
        });

        // 3. Mark Driver Busy
        if (assignedDriver) {
            await Driver.findByIdAndUpdate(assignedDriver._id, { $set: { status: 'Busy' } });
            try {
                await sendPushNotification(
                    assignedDriver._id,
                    'driver',
                    "New Delivery Assigned! 📦",
                    `Direct Order #${placedOrder.orderId} assigned. Drop address: ${parsedAddress.city || "Customer location"}.`,
                    { orderId: placedOrder._id.toString(), type: 'delivery_assigned' }
                );
            } catch (e) {}
        }

        return res.status(201).json({
            success: true,
            isPlaced: true,
            requiresPayment: false,
            message: "Direct pharmacy COD order placed successfully!",
            orderId: placedOrder.orderId,
            status: placedOrder.status,
            data: placedOrder
        });

    } catch (error) {
        console.error("pharmacyCreateOrder Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. CHECK QR PAYMENT STATUS & PLACE ORDER UPON PAYMENT CONFIRMATION
// Endpoint: GET /provider/pharmacy/orders/check-qr-payment/:orderId
// =========================================================================
const checkPharmacyQRPaymentStatus = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        const isObjectId = mongoose.isValidObjectId(orderId);
        const order = await PharmacyBooking.findOne({
            pharmacyId: new mongoose.Types.ObjectId(pharmacyId),
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                { orderId: String(orderId).trim() }
            ]
        });

        if (!order) {
            return res.status(404).json({ success: false, message: "Order not found." });
        }

        // If already paid
        if (order.paymentStatus === 'Paid' && order.status !== 'Pending') {
            return res.status(200).json({
                success: true,
                isPaid: true,
                isPlaced: true,
                orderStatus: order.status,
                paymentStatus: 'Paid',
                message: "Order has already been confirmed and placed!",
                orderId: order.orderId
            });
        }

        const rzpId = order.qrCodeDetails?.qrCodeId || order.paymentDetails?.razorpayOrderId;
        let amountReceived = 0;

        if (rzpId) {
            const check = await fetchRazorpayQRCode(rzpId);
            amountReceived = (check.payments_amount_received || 0) / 100;
        }

        // Dev Mode / Manual Confirmation Override:
        // Agar chemist frontend manual confirm bhejta hai ya Razorpay se amount verify ho jati hai:
        const isManuallyConfirmed = req.query.confirmManual === 'true';

        if (amountReceived >= order.billSummary.totalAmount || isManuallyConfirmed) {
            // Deduct Stock
            for (const item of order.items) {
                if (item.medicineId) {
                    await MedicineInventory.findOneAndUpdate(
                        { pharmacyId: order.pharmacyId, medicineId: item.medicineId },
                        { $inc: { stock_quantity: -Number(item.quantity) } }
                    );

                    const inv = await MedicineInventory.findOne({
                        pharmacyId: order.pharmacyId,
                        medicineId: item.medicineId
                    });
                    if (inv && inv.stock_quantity <= 0) {
                        inv.is_available = false;
                        await inv.save();
                    }
                }
            }

            // Assign Driver if selected
            if (order.driverId) {
                order.deliveryStatus = 'Assigned';
                order.status = 'Shipped';
                await Driver.findByIdAndUpdate(order.driverId, { $set: { status: 'Busy' } });
            } else {
                order.status = order.collectionType === 'Self Pickup' ? 'Packed' : 'Placed';
                order.deliveryStatus = 'PendingAssignment';
            }

            order.paymentStatus = 'Paid';
            if (order.qrCodeDetails) order.qrCodeDetails.status = 'closed';
            order.paymentDetails = {
                method: 'UPI-QR',
                amount: order.billSummary.totalAmount,
                currency: 'INR',
                status: 'captured',
                paidAt: new Date()
            };

            await order.save();

            return res.status(200).json({
                success: true,
                isPaid: true,
                isPlaced: true,
                orderStatus: order.status,
                paymentStatus: 'Paid',
                amountReceived: order.billSummary.totalAmount,
                message: "🎉 Payment verified! Order has been successfully PLACED and stock deducted.",
                orderId: order.orderId,
                data: order
            });
        }

        return res.status(200).json({
            success: true,
            isPaid: false,
            isPlaced: false,
            orderStatus: 'Pending',
            paymentStatus: 'Pending',
            amountExpected: order.billSummary.totalAmount,
            amountReceived,
            message: "Awaiting customer payment. Order will be placed upon scan and pay."
        });

    } catch (error) {
        console.error("checkPharmacyQRPaymentStatus Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 2. GET ONLY PHARMACY-CREATED ORDERS LIST
// Endpoint: GET /provider/pharmacy/orders/pharmacy-created/list?page=1&limit=20&status=...&search=...
// =========================================================================
const getPharmacyCreatedOrderList = async (req, res) => {
    try {
        const pharmacyId = req.user.id;
        const { status, search, page = 1, limit = 20 } = req.query;

        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.max(1, parseInt(limit) || 20);
        const skip = (pageNum - 1) * limitNum;

        // 🚨 STRICT QUERY: Only orders created directly by this pharmacy
        let query = {
            pharmacyId: new mongoose.Types.ObjectId(pharmacyId),
            $or: [
                { isDirectPharmacyCreated: true },
                { createdByPharmacyId: new mongoose.Types.ObjectId(pharmacyId) },
                { orderId: { $regex: /^DW-DIR-/i } } // Fallback match for direct prefix
            ]
        };

        if (status && status !== 'All') {
            query.status = status;
        }

        if (search && search.trim() !== '') {
            const cleanSearch = search.trim();
            query.$and = [
                {
                    $or: [
                        { orderId: { $regex: cleanSearch, $options: 'i' } },
                        { 'address.name': { $regex: cleanSearch, $options: 'i' } },
                        { 'address.phone': { $regex: cleanSearch, $options: 'i' } }
                    ]
                }
            ];
        }

        const [total, orders] = await Promise.all([
            PharmacyBooking.countDocuments(query),
            PharmacyBooking.find(query)
                .populate('userId', 'name phone email')
                .populate('driverId', 'name phone vehicleNumber vehicleType status profilePic')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const formattedOrders = orders.map(order => ({
            _id: order._id,
            orderId: order.orderId,
            status: order.status,
            deliveryStatus: order.deliveryStatus,
            collectionType: order.collectionType,
            paymentMethod: order.paymentMethod,
            paymentStatus: order.paymentStatus,
            deliveryOTP: order.deliveryOTP,
            anyInstruction: order.anyIntruction || "",

            customer: {
                id: order.userId?._id || null,
                name: order.address?.name || order.userId?.name || "Customer",
                phone: order.address?.phone || order.userId?.phone || "",
                email: order.userId?.email || ""
            },

            deliveryAddress: order.address,

            // Line items summary
            itemsCount: order.items?.length || 0,
            items: (order.items || []).map(i => ({
                medicineId: i.medicineId,
                name: i.name,
                price: i.price,
                mrp: i.mrp,
                quantity: i.quantity,
                total: i.price * i.quantity
            })),

            // Financials with Chemist's entered delivery fee
            billSummary: {
                itemTotal: order.billSummary?.itemTotal || 0,
                deliveryCharge: order.billSummary?.deliveryCharge || 0, // 👈 Pharmacy's manually entered charge
                taxableTotal: order.billSummary?.taxableTotal || 0,
                cgstTotal: order.billSummary?.cgstTotal || 0,
                sgstTotal: order.billSummary?.sgstTotal || 0,
                totalAmount: order.billSummary?.totalAmount || 0
            },

            assignedDriver: order.driverId ? {
                id: order.driverId._id,
                name: order.driverId.name,
                phone: order.driverId.phone,
                vehicleNumber: order.driverId.vehicleNumber,
                vehicleType: order.driverId.vehicleType,
                status: order.driverId.status
            } : null,

            createdAt: order.createdAt,
            formattedDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm A')
        }));

        return res.status(200).json({
            success: true,
            total,
            count: formattedOrders.length,
            currentPage: pageNum,
            totalPages: Math.ceil(total / limitNum) || 1,
            data: formattedOrders
        });

    } catch (error) {
        console.error("getPharmacyCreatedOrderList Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =========================================================================
// 3. GET SINGLE PHARMACY-CREATED ORDER DETAILS (By Mongo _id or custom orderId)
// Endpoint: GET /provider/pharmacy/orders/pharmacy-created/details/:orderId
// =========================================================================
const getPharmacyCreatedOrderDetails = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id;

        if (!orderId) {
            return res.status(400).json({ success: false, message: "orderId parameter is required." });
        }

        const isObjectId = mongoose.isValidObjectId(orderId);

        // 🚨 STRICT QUERY: Matches only if it is a pharmacy-created order belonging to this store
        const query = {
            pharmacyId: new mongoose.Types.ObjectId(pharmacyId),
            $and: [
                {
                    $or: [
                        { isDirectPharmacyCreated: true },
                        { createdByPharmacyId: new mongoose.Types.ObjectId(pharmacyId) },
                        { orderId: { $regex: /^DW-DIR-/i } }
                    ]
                },
                {
                    $or: [
                        ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(orderId) }] : []),
                        { orderId: String(orderId).trim() }
                    ]
                }
            ]
        };

        const order = await PharmacyBooking.findOne(query)
            .populate('userId', 'name phone email gender age profilePic')
            .populate('driverId', 'name phone vehicleNumber vehicleType status location profilePic')
            .populate('items.medicineId', 'name packaging image_url salt_composition')
            .lean();

        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Direct pharmacy order not found or you are not authorized to view this ticket."
            });
        }

        // Driver details mapping
        const driverDetails = order.driverId ? {
            id: order.driverId._id,
            name: order.driverId.name,
            phone: order.driverId.phone,
            vehicleNumber: order.driverId.vehicleNumber || "N/A",
            vehicleType: order.driverId.vehicleType || "Bike",
            profilePic: order.driverId.profilePic || null,
            status: order.driverId.status || "Busy",
            currentLocation: {
                lat: Number(order.driverId.location?.lat || 0),
                lng: Number(order.driverId.location?.lng || 0)
            }
        } : null;

        return res.status(200).json({
            success: true,
            data: {
                _id: order._id,
                orderId: order.orderId,
                isDirectPharmacyCreated: true,
                orderType: 'Direct Counter/Store Order',
                status: order.status,
                deliveryStatus: order.deliveryStatus,
                collectionType: order.collectionType,
                deliveryOTP: order.deliveryOTP,
                anyInstruction: order.anyIntruction || "",

                customer: {
                    id: order.userId?._id || null,
                    name: order.address?.name || order.userId?.name || "Customer",
                    phone: order.address?.phone || order.userId?.phone || "",
                    email: order.userId?.email || "",
                    gender: order.userId?.gender || null,
                    age: order.userId?.age || null
                },

                deliveryAddress: order.address,

                itemsCount: order.items?.length || 0,
                items: (order.items || []).map(item => ({
                    medicineId: item.medicineId?._id || item.medicineId,
                    name: item.name,
                    image: item.medicineId?.image_url?.[0] || null,
                    packaging: item.medicineId?.packaging || "10 tablets in 1 strip",
                    price: Number(item.price || 0),
                    mrp: Number(item.mrp || item.price || 0),
                    quantity: Number(item.quantity || 1),
                    duration: item.duration || "Full Course",
                    hsn_number: item.hsn_number || "30049099",
                    taxableAmount: item.taxableAmount || 0,
                    cgstAmount: item.cgstAmount || 0,
                    sgstAmount: item.sgstAmount || 0,
                    lineTotal: (Number(item.price || 0) * Number(item.quantity || 1))
                })),

                // Financial Breakdown (Includes exact manual delivery fee entered by pharmacy)
                billSummary: {
                    itemTotal: order.billSummary?.itemTotal || 0,
                    originalItemTotal: order.billSummary?.originalItemTotal || order.billSummary?.itemTotal || 0,
                    comboSavings: order.billSummary?.comboSavings || 0,
                    deliveryCharge: order.billSummary?.deliveryCharge || 0, // 👈 Pharmacy's entered charge
                    taxableTotal: order.billSummary?.taxableTotal || 0,
                    cgstTotal: order.billSummary?.cgstTotal || 0,
                    sgstTotal: order.billSummary?.sgstTotal || 0,
                    totalAmount: order.billSummary?.totalAmount || 0
                },

                paymentInfo: {
                    method: order.paymentMethod,
                    status: order.paymentStatus
                },

                assignedDriver: driverDetails,

                timestamps: {
                    createdAt: order.createdAt,
                    formattedDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm A'),
                    startedAt: order.startedAt || null,
                    arrivedAt: order.arrivedAt || null,
                    deliveredAt: order.deliveredAt || null
                }
            }
        });

    } catch (error) {
        console.error("getPharmacyCreatedOrderDetails Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};


////////////////////////////////////////////////////////////////////////////
//////////////// Bill Generated by Pharmacy (Direct Order) Helper //////////////////
////////////////////////////////////////////////////////////////////////////
// =========================================================================
// 🧾 HELPER 1: PATH & FILE RESOLVERS (For Signature Image & Invoice PDF)
// =========================================================================
const normalizeInvoiceAssetUrl = (filePath) => {
    if (!filePath || typeof filePath !== 'string') return null;
    const trimmed = filePath.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
    let cleanPath = trimmed.replace(/\\/g, '/').replace(/^public\//, '');
    if (!cleanPath.startsWith('/')) cleanPath = '/' + cleanPath;
    return cleanPath;
};

const resolveLocalAssetPath = (filePath) => {
    if (!filePath || typeof filePath !== 'string') return null;
    if (filePath.startsWith('http://') || filePath.startsWith('https://')) return null;

    const clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const candidates = [
        path.join(process.cwd(), clean),
        path.join(process.cwd(), 'public', clean),
        path.join(process.cwd(), 'public', clean.replace(/^public\//, ''))
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
};

// =========================================================================
// 🧾 HELPER 2: BUILD COMPLETE TAX INVOICE PAYLOAD (Matches Screenshot 1:1)
// =========================================================================
const buildPharmacyInvoiceData = async (orderIdOrDoc, ownerFilter = {}) => {
    let order = null;

    if (typeof orderIdOrDoc === 'string' || mongoose.isValidObjectId(orderIdOrDoc)) {
        const cleanId = String(orderIdOrDoc).trim();
        const isObjectId = mongoose.isValidObjectId(cleanId);

        order = await PharmacyBooking.findOne({
            ...ownerFilter,
            $or: [
                ...(isObjectId ? [{ _id: new mongoose.Types.ObjectId(cleanId) }] : []),
                { orderId: cleanId }
            ]
        })
            .populate({
                path: 'pharmacyId',
                select: 'name address city state country phone email documents.cinNumber documents.gstNumber documents.tanNumber documents.panNumber documents.drugLicenseNumber documents.foodLicenseNumber documents.signatureImage documents.drugLicenses documents.drugLicenseType'
            })
            .populate('userId', 'name phone email')
            .populate('items.medicineId', 'name packaging')
            .lean();
    } else if (orderIdOrDoc && orderIdOrDoc._id) {
        order = orderIdOrDoc;
    }

    if (!order) return null;

    const pharma = order.pharmacyId || {};
    const pharmaDocs = pharma.documents || {};
    const gstNumber = (pharmaDocs.gstNumber || "").trim();
    const stateCode = gstNumber.length >= 2 ? gstNumber.substring(0, 2) : "N/A";

    const pharmacyAddressParts = [
        pharma.address,
        pharma.city,
        pharma.state,
        pharma.country
    ].filter(v => v && String(v).trim() !== "");

    const signatureUrl = normalizeInvoiceAssetUrl(pharmaDocs.signatureImage);
    const signatureLocalPath = resolveLocalAssetPath(pharmaDocs.signatureImage);

    // Customer details (Address object + User fallback)
    const addr = order.address || {};
    const customerName = (addr.name && String(addr.name).trim()) || order.userId?.name || "Customer";
    const customerPhone = (addr.phone && String(addr.phone).trim()) || order.userId?.phone || "N/A";
    const customerAddressParts = [
        addr.houseNo,
        addr.address,
        addr.sector,
        addr.landmark,
        addr.city,
        addr.state,
        addr.pincode
    ].filter(v => v && String(v).trim() !== "");

    const customerFullAddress = order.collectionType === 'Self Pickup' && customerAddressParts.length === 0
        ? "Self Pickup at Pharmacy Store"
        : (customerAddressParts.join(', ') || "N/A");

    // Items & GST Calculation
    let calculatedItemTotal = 0;
    let calculatedTaxableTotal = 0;
    let calculatedCgstTotal = 0;
    let calculatedSgstTotal = 0;
    const gstSlabBreakdown = {};

    const enrichedItems = await Promise.all((order.items || []).map(async (item, index) => {
        const orderedQty = Number(item.quantity || 1);
        const freeQty = Number(item.freeQuantity || 0);
        const chargeableQty = Math.max(0, orderedQty - freeQty);

        const rate = Number(item.price || 0);
        const mrp = Number(item.mrp || rate);
        const lineAmount = Number((rate * chargeableQty).toFixed(2));

        let hsn = (item.hsn_number && String(item.hsn_number).trim() !== "") ? String(item.hsn_number).trim() : "30049099";
        let batchNo = item.batch_number || "N/A";
        let expDate = item.expiry_date || "N/A";
        let pack = item.packaging || item.medicineId?.packaging || "10 TAB";

        const medId = item.medicineId?._id || item.medicineId;
        if (medId && (batchNo === "N/A" || expDate === "N/A")) {
            const inv = await MedicineInventory.findOne({
                pharmacyId: pharma._id || order.pharmacyId,
                medicineId: medId
            }).sort({ expiry_date: 1 }).lean();

            if (inv) {
                if (inv.batch_number) batchNo = inv.batch_number;
                if (inv.expiry_date) expDate = moment(inv.expiry_date).format('MM/YY');
                if (inv.hsn_number && (!item.hsn_number || item.hsn_number === "")) hsn = inv.hsn_number;
            }
        }

        // Dynamic HSN slab lookup
        let cgstP = item.cgstPercent;
        let sgstP = item.sgstPercent;

        if (cgstP === undefined || sgstP === undefined || (cgstP === 0 && sgstP === 0)) {
            const hsnDoc = await HsnMaster.findOne({ hsnCode: hsn, isActive: true }).lean();
            if (hsnDoc && hsnDoc.totalGstPercent !== undefined) {
                const totalGst = Number(hsnDoc.totalGstPercent || 0);
                cgstP = totalGst / 2;
                sgstP = totalGst / 2;
            } else {
                const isSupplement = hsn.startsWith('21');
                cgstP = isSupplement ? 9 : 6;
                sgstP = isSupplement ? 9 : 6;
            }
        }

        const totalGstP = Number(cgstP) + Number(sgstP);
        const taxableAmt = item.taxableAmount && item.taxableAmount > 0
            ? Number(item.taxableAmount)
            : Number((lineAmount / (1 + (totalGstP / 100))).toFixed(2));

        const cgstAmt = item.cgstAmount && item.cgstAmount > 0
            ? Number(item.cgstAmount)
            : Number((taxableAmt * (cgstP / 100)).toFixed(2));

        const sgstAmt = item.sgstAmount && item.sgstAmount > 0
            ? Number(item.sgstAmount)
            : Number((taxableAmt * (sgstP / 100)).toFixed(2));

        calculatedItemTotal += lineAmount;
        calculatedTaxableTotal += taxableAmt;
        calculatedCgstTotal += cgstAmt;
        calculatedSgstTotal += sgstAmt;

        const slabKey = `${totalGstP}%`;
        if (!gstSlabBreakdown[slabKey]) {
            gstSlabBreakdown[slabKey] = {
                gstClass: slabKey,
                taxableValue: 0,
                cgstAmount: 0,
                sgstAmount: 0
            };
        }
        gstSlabBreakdown[slabKey].taxableValue = Number((gstSlabBreakdown[slabKey].taxableValue + taxableAmt).toFixed(2));
        gstSlabBreakdown[slabKey].cgstAmount = Number((gstSlabBreakdown[slabKey].cgstAmount + cgstAmt).toFixed(2));
        gstSlabBreakdown[slabKey].sgstAmount = Number((gstSlabBreakdown[slabKey].sgstAmount + sgstAmt).toFixed(2));

        return {
            srNo: index + 1,
            medicineId: medId || null,
            name: item.name || item.medicineId?.name || "Medicine",
            pack,
            batchNo,
            expiry: expDate,
            hsn,
            qty: orderedQty,
            freeQty,
            mrp: Number(mrp.toFixed(2)),
            rate: Number(rate.toFixed(2)),
            taxable: Number(taxableAmt.toFixed(2)),
            cgstPercent: cgstP,
            sgstPercent: sgstP,
            cgstAmount: Number(cgstAmt.toFixed(2)),
            sgstAmount: Number(sgstAmt.toFixed(2)),
            amount: lineAmount
        };
    }));

    const bill = order.billSummary || {};
    const itemsSubtotal = Number((bill.itemTotal ?? calculatedItemTotal).toFixed(2));
    const deliveryCharge = Number(bill.deliveryCharge || 0);
    const rapidDeliveryCharge = Number(bill.rapidDeliveryCharge || 0);
    const slotCharge = Number(bill.slotCharge || 0);
    const deliveryLogisticsFee = Number((deliveryCharge + rapidDeliveryCharge + slotCharge).toFixed(2));
    const couponDiscount = Number(bill.couponDiscount || 0);
    const comboSavings = Number(bill.comboSavings || 0);
    const grandTotal = Number((bill.totalAmount ?? Math.max(0, itemsSubtotal - couponDiscount + deliveryLogisticsFee)).toFixed(2));

    const invoiceNumber = order.invoiceDetails?.invoiceNumber || order.orderId;
    const savedPdfUrl = order.invoiceDetails?.pdfUrl || null;

    return {
        orderMongoId: order._id,
        orderId: order.orderId,
        invoiceNumber,
        invoicePdfUrl: savedPdfUrl,
        invoiceMeta: {
            invoiceNumber,
            invoiceDate: order.createdAt,
            formattedInvoiceDate: moment(order.createdAt).format('DD MMM YYYY, hh:mm a'),
            paymentMode: order.paymentMethod || 'COD',
            paymentStatus: order.paymentStatus || 'Pending',
            orderStatus: order.status || 'Placed',
            collectionType: order.collectionType || 'Home Delivery'
        },
        sellerPharmacy: {
            id: pharma._id || null,
            name: pharma.name || "Pharmacy Partner",
            address: pharmacyAddressParts.join(', ') || "N/A",
            city: pharma.city || "",
            state: pharma.state || "",
            phone: pharma.phone || "N/A",
            email: pharma.email || "N/A",
            cinNumber: pharmaDocs.cinNumber || "N/A",
            gstNumber: gstNumber || "N/A",
            stateCode,
            tanNumber: pharmaDocs.tanNumber || "",
            panNumber: pharmaDocs.panNumber || "",
            drugLicenseNumber: pharmaDocs.drugLicenseNumber || "N/A",
            foodLicenseNumber: pharmaDocs.foodLicenseNumber || "N/A",
            signatureImage: signatureUrl,
            _signatureLocalPath: signatureLocalPath // Internal use for PDF
        },
        customer: {
            id: order.userId?._id || null,
            name: customerName,
            address: customerFullAddress,
            phone: customerPhone,
            email: order.userId?.email || "",
            addressBreakdown: addr
        },
        items: enrichedItems,
        gstBreakdown: Object.values(gstSlabBreakdown),
        billSummary: {
            itemsSubtotal,
            originalItemTotal: Number((bill.originalItemTotal || itemsSubtotal).toFixed(2)),
            comboSavings,
            couponDiscount,
            taxableAmount: Number(calculatedTaxableTotal.toFixed(2)),
            cgstTotal: Number(calculatedCgstTotal.toFixed(2)),
            sgstTotal: Number(calculatedSgstTotal.toFixed(2)),
            deliveryCharge,
            rapidDeliveryCharge,
            slotCharge,
            deliveryLogisticsFee,
            grandTotal,
            amountInWords: numberToWordsIndian(grandTotal)
        },
        termsAndConditions: [
            "1. Goods once sold will not be returned or exchanged without batch verification.",
            "2. All medicines dispensed strictly under registered pharmacist supervision.",
            "3. Store medicines in cool, dry conditions away from direct sunlight.",
            "4. All disputes subject to local jurisdiction only."
        ],
        platformDisclaimer: "Facilitated by HealthKangaroo: HealthKangaroo is a digital healthcare technology platform facilitating transaction of business. Products and medicines are directly supplied, billed, and dispensed by the licensed pharmacy vendor shown above. Delivery personnel acts as an authorized delivery agent.",
        signatory: {
            forLabel: `FOR ${(pharma.name || "PHARMACY").toUpperCase()}`,
            subLabel: "(AUTHORISED SIGNATORY)",
            signatureImage: signatureUrl
        },
        footerNote: "Computer Generated Invoice | Dispensed strictly under Registered Pharmacist"
    };
};

// =========================================================================
// 📄 HELPER 3: GENERATE PDF BUFFER (Exact Match to Tax Invoice Layout)
// =========================================================================
const generatePharmacyInvoicePdfBuffer = (invoiceData) => {
    return new Promise((resolve, reject) => {
        try {
            const doc = new PDFDocument({ size: 'A4', margin: 32, bufferPages: true });
            const chunks = [];
            doc.on('data', chunk => chunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', reject);

            // Optional Unicode font check for ₹ symbol (falls back safely to Rs. if font not present)
            let currencyPrefix = 'Rs. ';
            let regularFont = 'Helvetica';
            let boldFont = 'Helvetica-Bold';
            const customRegularFont = path.join(process.cwd(), 'public', 'fonts', 'DejaVuSans.ttf');
            const customBoldFont = path.join(process.cwd(), 'public', 'fonts', 'DejaVuSans-Bold.ttf');
            if (fs.existsSync(customRegularFont)) {
                doc.registerFont('CustomRegular', customRegularFont);
                doc.registerFont('CustomBold', fs.existsSync(customBoldFont) ? customBoldFont : customRegularFont);
                regularFont = 'CustomRegular';
                boldFont = 'CustomBold';
                currencyPrefix = '₹';
            }

            const fmtMoney = (val) => `${currencyPrefix}${Number(val || 0).toFixed(2)}`;

            const pageWidth = doc.page.width; // 595.28
            const leftMargin = 32;
            const contentWidth = pageWidth - 64; // 531.28
            const teal = '#0D9488';
            const darkText = '#111827';
            const mutedText = '#4B5563';
            const borderGray = '#D1D5DB';
            const lightGrayBg = '#F9FAFB';

            let y = 32;

            // --- 1. TOP HEADER ---
            // Left Logo Badge (Vector emblem)
            doc.save();
            doc.circle(leftMargin + 20, y + 20, 18).lineWidth(2).strokeColor(teal).stroke();
            doc.fillColor(teal).font(boldFont).fontSize(11).text('HK', leftMargin + 11, y + 14);
            doc.restore();

            doc.fillColor(teal).font(boldFont).fontSize(14).text('HEALTH KANGAROO', leftMargin + 48, y + 6);
            doc.fillColor(mutedText).font(regularFont).fontSize(7.5).text('FACILITATED BY HEALTHKANGAROO PLATFORM', leftMargin + 48, y + 24);

            // Right Header
            doc.fillColor(darkText).font(boldFont).fontSize(14)
                .text('TAX INVOICE / RETAIL BILL', leftMargin + 250, y + 4, { width: contentWidth - 250, align: 'right' });

            // Invoice Pill Box
            const invPillText = `Invoice #: ${invoiceData.invoiceMeta.invoiceNumber}`;
            doc.font(boldFont).fontSize(8.5);
            const pillWidth = Math.min(220, doc.widthOfString(invPillText) + 20);
            const pillX = leftMargin + contentWidth - pillWidth;
            doc.roundedRect(pillX, y + 23, pillWidth, 18, 4).lineWidth(1).strokeColor(teal).fillAndStroke('#F0FDFA', teal);
            doc.fillColor(darkText).text(invPillText, pillX, y + 27.5, { width: pillWidth, align: 'center' });

            y += 50;
            doc.moveTo(leftMargin, y).lineTo(leftMargin + contentWidth, y).lineWidth(1.5).strokeColor(teal).stroke();
            y += 12;

            // --- 2. SELLER & BUYER BOXES ---
            const boxGap = 14;
            const boxWidth = (contentWidth - boxGap) / 2;
            const seller = invoiceData.sellerPharmacy;
            const customer = invoiceData.customer;

            const sellerLines = [
                { text: seller.name, bold: true, size: 10 },
                { text: seller.address, bold: false, size: 7.8 },
                { text: `Phone: ${seller.phone}`, bold: false, size: 7.8 },
                { text: `Email: ${seller.email}`, bold: false, size: 7.8 },
                { text: `CIN: ${seller.cinNumber}`, bold: false, size: 7.8 },
                { text: `GST NO: ${seller.gstNumber}`, bold: false, size: 7.8 },
                { text: `D.L. NO: ${seller.drugLicenseNumber}`, bold: false, size: 7.8 },
                { text: `Food Lic No: ${seller.foodLicenseNumber}`, bold: false, size: 7.8 }
            ];

            const customerLines = [
                { text: customer.name, bold: true, size: 10 },
                { text: customer.address, bold: false, size: 7.8 },
                { text: `Phone: ${customer.phone}`, bold: true, size: 7.8 }
            ];

            const measureBoxHeight = (lines) => {
                let h = 24;
                for (const l of lines) {
                    doc.font(l.bold ? boldFont : regularFont).fontSize(l.size);
                    h += doc.heightOfString(l.text || 'N/A', { width: boxWidth - 20 }) + 3;
                }
                return h + 8;
            };

            const infoBoxHeight = Math.max(measureBoxHeight(sellerLines), measureBoxHeight(customerLines), 115);

            // Draw Left (Seller) Box
            doc.roundedRect(leftMargin, y, boxWidth, infoBoxHeight, 4).lineWidth(0.7).fillAndStroke(lightGrayBg, borderGray);
            let sy = y + 10;
            doc.fillColor(teal).font(boldFont).fontSize(7.5).text('DISPENSED & SOLD BY (SELLER PHARMACY)', leftMargin + 10, sy, { width: boxWidth - 20 });
            sy += 13;
            for (const l of sellerLines) {
                doc.fillColor(darkText).font(l.bold ? boldFont : regularFont).fontSize(l.size);
                const textVal = l.text || 'N/A';
                doc.text(textVal, leftMargin + 10, sy, { width: boxWidth - 20 });
                sy += doc.heightOfString(textVal, { width: boxWidth - 20 }) + 3;
            }

            // Draw Right (Customer) Box
            const rightBoxX = leftMargin + boxWidth + boxGap;
            doc.roundedRect(rightBoxX, y, boxWidth, infoBoxHeight, 4).lineWidth(0.7).fillAndStroke(lightGrayBg, borderGray);
            let cy = y + 10;
            doc.fillColor(teal).font(boldFont).fontSize(7.5).text('BILLED & DELIVERED TO (CUSTOMER)', rightBoxX + 10, cy, { width: boxWidth - 20 });
            cy += 13;
            for (const l of customerLines) {
                doc.fillColor(darkText).font(l.bold ? boldFont : regularFont).fontSize(l.size);
                const textVal = l.text || 'N/A';
                doc.text(textVal, rightBoxX + 10, cy, { width: boxWidth - 20 });
                cy += doc.heightOfString(textVal, { width: boxWidth - 20 }) + 3;
            }

            y += infoBoxHeight + 12;

            // --- 3. META STRIP ---
            doc.roundedRect(leftMargin, y, contentWidth, 24, 3).fill('#F3F4F6');
            const metaColW = contentWidth / 4;
            const metaItems = [
                `Invoice Date: ${invoiceData.invoiceMeta.formattedInvoiceDate}`,
                `Payment Mode: ${invoiceData.invoiceMeta.paymentMode}`,
                `Payment Status: ${invoiceData.invoiceMeta.paymentStatus}`,
                `Order Status: ${invoiceData.invoiceMeta.orderStatus}`
            ];
            metaItems.forEach((mText, i) => {
                doc.fillColor(darkText).font(boldFont).fontSize(7.5)
                    .text(mText, leftMargin + 8 + i * metaColW, y + 8, { width: metaColW - 10 });
            });
            y += 32;

            // --- 4. ITEMS TABLE ---
            const cols = [
                { label: '#', w: 20, align: 'left' },
                { label: 'ITEM NAME', w: 108, align: 'left' },
                { label: 'PACK', w: 42, align: 'left' },
                { label: 'BATCH NO', w: 46, align: 'left' },
                { label: 'EXP.', w: 34, align: 'left' },
                { label: 'HSN', w: 40, align: 'left' },
                { label: 'QTY', w: 24, align: 'center' },
                { label: 'MRP', w: 38, align: 'right' },
                { label: 'RATE', w: 38, align: 'right' },
                { label: 'TAXABLE', w: 43, align: 'right' },
                { label: 'CGST%', w: 28, align: 'center' },
                { label: 'SGST%', w: 28, align: 'center' },
                { label: 'AMOUNT', w: 42, align: 'right' }
            ];

            const drawItemsHeader = (topY) => {
                doc.rect(leftMargin, topY, contentWidth, 20).fill('#1F2937');
                let cx = leftMargin;
                doc.fillColor('#FFFFFF').font(boldFont).fontSize(6.5);
                cols.forEach(c => {
                    doc.text(c.label, cx + 2, topY + 6.5, { width: c.w - 4, align: c.align });
                    cx += c.w;
                });
                return topY + 20;
            };

            y = drawItemsHeader(y);

            for (const item of invoiceData.items) {
                doc.font(regularFont).fontSize(7);
                const nameHeight = doc.heightOfString(item.name || '', { width: cols[1].w - 4 });
                const rowH = Math.max(20, nameHeight + 10);

                if (y + rowH > doc.page.height - 100) {
                    doc.addPage();
                    y = 32;
                    y = drawItemsHeader(y);
                }

                doc.rect(leftMargin, y, contentWidth, rowH).lineWidth(0.5).strokeColor('#E5E7EB').stroke();

                const rowVals = [
                    String(item.srNo),
                    item.name,
                    item.pack,
                    item.batchNo,
                    item.expiry,
                    item.hsn,
                    String(item.qty),
                    fmtMoney(item.mrp),
                    fmtMoney(item.rate),
                    fmtMoney(item.taxable),
                    `${item.cgstPercent}%`,
                    `${item.sgstPercent}%`,
                    fmtMoney(item.amount)
                ];

                let cx = leftMargin;
                doc.fillColor(darkText).font(regularFont).fontSize(7);
                cols.forEach((c, idx) => {
                    doc.text(rowVals[idx], cx + 2, y + 6, { width: c.w - 4, align: c.align });
                    cx += c.w;
                });

                y += rowH;
            }

            y += 14;

            // --- 5. GST TAX BREAKDOWN ---
            const slabs = invoiceData.gstBreakdown.length > 0
                ? invoiceData.gstBreakdown
                : [{ gstClass: '12%', taxableValue: invoiceData.billSummary.taxableAmount, cgstAmount: invoiceData.billSummary.cgstTotal, sgstAmount: invoiceData.billSummary.sgstTotal }];

            const gstBlockHeight = 20 + 4 * 18;
            if (y + gstBlockHeight > doc.page.height - 150) {
                doc.addPage();
                y = 32;
            }

            doc.fillColor(darkText).font(boldFont).fontSize(8.5).text('GST TAX BREAKDOWN', leftMargin, y);
            y += 14;

            const gstLabelW = 220;
            const slabW = (contentWidth - gstLabelW) / slabs.length;

            // Row 1 Header
            doc.rect(leftMargin, y, contentWidth, 18).fillAndStroke('#F3F4F6', borderGray);
            doc.fillColor(darkText).font(boldFont).fontSize(7.5).text('GST CLASS', leftMargin + 10, y + 5.5, { width: gstLabelW - 20, align: 'center' });
            slabs.forEach((s, idx) => {
                doc.text(s.gstClass, leftMargin + gstLabelW + idx * slabW, y + 5.5, { width: slabW, align: 'center' });
            });
            y += 18;

            const gstRows = [
                { label: 'TAXABLE VALUE', key: 'taxableValue' },
                { label: 'CGST AMOUNT', key: 'cgstAmount' },
                { label: 'SGST AMOUNT', key: 'sgstAmount' }
            ];

            gstRows.forEach(gr => {
                doc.rect(leftMargin, y, contentWidth, 18).lineWidth(0.5).strokeColor(borderGray).stroke();
                doc.fillColor(darkText).font(boldFont).fontSize(7.5).text(gr.label, leftMargin + 10, y + 5.5, { width: gstLabelW - 20, align: 'center' });
                doc.font(regularFont).fontSize(7.5);
                slabs.forEach((s, idx) => {
                    doc.text(fmtMoney(s[gr.key]), leftMargin + gstLabelW + idx * slabW, y + 5.5, { width: slabW, align: 'center' });
                });
                y += 18;
            });

            y += 16;

            // --- 6. TERMS & CONDITIONS + BILL TOTALS ---
            if (y + 180 > doc.page.height - 40) {
                doc.addPage();
                y = 32;
            }

            const leftColW = 275;
            const rightColX = leftMargin + leftColW + 25;
            const rightColW = contentWidth - leftColW - 25;

            let ly = y;
            doc.fillColor(darkText).font(boldFont).fontSize(8).text('TERMS & CONDITIONS:', leftMargin, ly);
            ly += 12;
            doc.fillColor(mutedText).font(regularFont).fontSize(7.2);
            invoiceData.termsAndConditions.forEach(t => {
                doc.text(t, leftMargin, ly, { width: leftColW });
                ly += doc.heightOfString(t, { width: leftColW }) + 2;
            });
            ly += 8;
            doc.fillColor(darkText).font(boldFont).fontSize(8).text('Amount in Words:', leftMargin, ly);
            ly += 11;
            doc.text(`[ ${invoiceData.billSummary.amountInWords} ]`, leftMargin, ly, { width: leftColW });
            ly += doc.heightOfString(`[ ${invoiceData.billSummary.amountInWords} ]`, { width: leftColW }) + 8;

            // Right Summary
            let ry = y;
            const summaryLines = [
                { label: 'Items Subtotal:', val: fmtMoney(invoiceData.billSummary.itemsSubtotal) },
                { label: 'Taxable Amount:', val: fmtMoney(invoiceData.billSummary.taxableAmount) },
                ...(invoiceData.billSummary.couponDiscount > 0 ? [{ label: 'Coupon Discount:', val: `- ${fmtMoney(invoiceData.billSummary.couponDiscount)}` }] : []),
                { label: 'Delivery Logistics Fee:', val: fmtMoney(invoiceData.billSummary.deliveryLogisticsFee) }
            ];

            summaryLines.forEach(sl => {
                doc.fillColor(mutedText).font(regularFont).fontSize(8).text(sl.label, rightColX, ry, { width: rightColW - 80 });
                doc.fillColor(darkText).font(regularFont).fontSize(8).text(sl.val, rightColX + rightColW - 80, ry, { width: 80, align: 'right' });
                ry += 14;
            });

            ry += 4;
            doc.moveTo(rightColX, ry).lineTo(rightColX + rightColW, ry).lineWidth(1.5).strokeColor(teal).stroke();
            ry += 8;

            doc.fillColor(darkText).font(boldFont).fontSize(11).text('Grand Total:', rightColX, ry, { width: rightColW - 95 });
            doc.fillColor(teal).font(boldFont).fontSize(11).text(fmtMoney(invoiceData.billSummary.grandTotal), rightColX + rightColW - 95, ry, { width: 95, align: 'right' });
            ry += 20;

            y = Math.max(ly, ry) + 10;

            // --- 7. DISCLAIMER BOX ---
            doc.font(regularFont).fontSize(7);
            const discH = doc.heightOfString(invoiceData.platformDisclaimer, { width: contentWidth - 16 }) + 14;
            doc.roundedRect(leftMargin, y, contentWidth, discH, 3).fill('#F3F4F6');
            doc.fillColor(mutedText).text(invoiceData.platformDisclaimer, leftMargin + 8, y + 7, { width: contentWidth - 16 });
            y += discH + 16;

            // --- 8. PHARMACY SIGNATURE IMAGE & FOOTER ---
            if (y + 75 > doc.page.height - 30) {
                doc.addPage();
                y = 32;
            }

            const sigBlockX = leftMargin + contentWidth - 170;
            if (seller._signatureLocalPath) {
                try {
                    doc.image(seller._signatureLocalPath, sigBlockX + 40, y, { fit: [90, 36], align: 'center', valign: 'center' });
                } catch (imgErr) {
                    // Fallback line if image format unsupported by pdfkit (e.g. webp)
                    doc.moveTo(sigBlockX + 20, y + 32).lineTo(sigBlockX + 150, y + 32).lineWidth(0.8).strokeColor(mutedText).stroke();
                }
            } else {
                doc.moveTo(sigBlockX + 20, y + 32).lineTo(sigBlockX + 150, y + 32).lineWidth(0.8).strokeColor(mutedText).stroke();
            }

            doc.fillColor(darkText).font(boldFont).fontSize(8)
                .text(invoiceData.signatory.forLabel, sigBlockX, y + 40, { width: 170, align: 'center' });
            doc.fillColor(mutedText).font(regularFont).fontSize(7)
                .text(invoiceData.signatory.subLabel, sigBlockX, y + 51, { width: 170, align: 'center' });

            doc.fillColor(mutedText).font(regularFont).fontSize(7)
                .text(invoiceData.footerNote, leftMargin, y + 46, { width: 320 });

            doc.end();
        } catch (err) {
            reject(err);
        }
    });
};

// =========================================================================
// 🧾 1. PHARMACY: GENERATE BILL & SAVE PDF (With Pharmacy Signature)
// Endpoint: POST /provider/pharmacy/orders/generate-bill/:orderId
// =========================================================================
const generatePharmacyOrderBill = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id || req.user._id;

        const invoiceData = await buildPharmacyInvoiceData(orderId, { pharmacyId });
        if (!invoiceData) {
            return res.status(404).json({ success: false, message: "Order not found or unauthorized." });
        }

        // Ensure directory exists: public/uploads/pharmacy_invoices
        const invoiceDir = path.join(process.cwd(), 'public', 'uploads', 'pharmacy_invoices');
        if (!fs.existsSync(invoiceDir)) {
            fs.mkdirSync(invoiceDir, { recursive: true });
        }

        const safeFileName = `Invoice-${String(invoiceData.invoiceNumber).replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`;
        const fullFilePath = path.join(invoiceDir, safeFileName);
        const publicPdfUrl = `/uploads/pharmacy_invoices/${safeFileName}`;

        // Generate PDF Buffer & Save to Disk
        const pdfBuffer = await generatePharmacyInvoicePdfBuffer(invoiceData);
        fs.writeFileSync(fullFilePath, pdfBuffer);

        // Save Invoice Metadata into Order
        await PharmacyBooking.findByIdAndUpdate(invoiceData.orderMongoId, {
            $set: {
                invoiceDetails: {
                    invoiceNumber: invoiceData.invoiceNumber,
                    pdfUrl: publicPdfUrl,
                    generatedAt: new Date(),
                    generatedBy: pharmacyId
                }
            }
        });

        // Clean internal local path before sending JSON response
        const responseData = { ...invoiceData };
        if (responseData.sellerPharmacy) {
            delete responseData.sellerPharmacy._signatureLocalPath;
        }
        responseData.invoicePdfUrl = publicPdfUrl;
        responseData.downloadUrl = `/provider/pharmacy/orders/invoice/download/${invoiceData.orderId}`;

        return res.status(200).json({
            success: true,
            message: "Pharmacy Tax Invoice bill & PDF generated successfully!",
            data: responseData
        });
    } catch (error) {
        console.error("generatePharmacyOrderBill Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};



// =========================================================================
// 🧾 3. PHARMACY: DOWNLOAD INVOICE PDF
// Endpoint: GET /provider/pharmacy/orders/invoice/download/:orderId
// =========================================================================
const downloadPharmacyOrderInvoice = async (req, res) => {
    try {
        const { orderId } = req.params;
        const pharmacyId = req.user.id || req.user._id;

        const invoiceData = await buildPharmacyInvoiceData(orderId, { pharmacyId });
        if (!invoiceData) {
            return res.status(404).json({ success: false, message: "Order not found or unauthorized." });
        }

        const pdfBuffer = await generatePharmacyInvoicePdfBuffer(invoiceData);
        const safeFileName = `Invoice-${String(invoiceData.invoiceNumber).replace(/[^a-zA-Z0-9_-]/g, '')}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
        res.setHeader('Content-Length', pdfBuffer.length);
        return res.send(pdfBuffer);
    } catch (error) {
        console.error("downloadPharmacyOrderInvoice Error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = { getPharmacyDashboardStats, getPharmacyOrders,getPharmacyRapidOrders, getAvailableDrivers,getPharmacyOrderDetails, assignDriverManual, triggerAutoAssignment,reassignDriverManual,updateOrderStatus,

    submitPharmacistReview,getProviderPrescriptionRequests, getProviderPrescriptionRequestDetails, startPrescriptionReview,rejectPrescriptionRequest,getCancelAndReturnOrders, trackPharmacyDrivers, getUnassignedDriverOrders,
    getDriverLiveTrackDetails, getPharmacyOrderInvoiceDetails,
     handleReturnRequestAction,approveReturnAndAssignDriver, rejectReturnRequest,confirmStoreReturnReceipt, pharmacyCreateOrder,
    getPharmacyCreatedOrderList, getPharmacyCreatedOrderDetails, checkPharmacyQRPaymentStatus, generatePharmacyOrderBill, downloadPharmacyOrderInvoice,generatePharmacyInvoicePdfBuffer,buildPharmacyInvoiceData
 };