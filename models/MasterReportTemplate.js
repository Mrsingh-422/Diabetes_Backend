// models/MasterReportTemplate.js
const mongoose = require('mongoose');

const masterReportTemplateSchema = new mongoose.Schema({
    testName: { 
        type: String, 
        required: true, 
        trim: true,
        index: true
    }, // e.g., "Complete Blood Count (CBC)"
    gender: {
        type: String,
        enum: ['Male', 'Female', 'Both'],
        default: 'Both',
        index: true
    },
    parameters: [{
        name: { 
            type: String, 
            required: true, 
            trim: true 
        }, // e.g., "Haemoglobin (HB)"
        unit: { 
            type: String, 
            default: "" 
        }, // e.g., "g/dL"
        minRef: { 
            type: String, 
            default: "" 
        }, 
        maxRef: { 
            type: String, 
            default: "" 
        },
        type: { 
            type: String, 
            enum: ['numeric', 'text'], 
            default: 'numeric'
        },
        method: { 
            type: String, 
            default: "N/A" 
        }, // e.g., "Spectrophotometry"
        machine: { 
            type: String, 
            default: "Automated Analyzer" 
        }, // e.g., "Yumizen H2500"
        interpretation: { 
            type: String, 
            default: "" 
        }
    }]
}, { timestamps: true });

masterReportTemplateSchema.index({ testName: 1, gender: 1 }, { unique: true });

module.exports = mongoose.model('MasterReportTemplate', masterReportTemplateSchema);