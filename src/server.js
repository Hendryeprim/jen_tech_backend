const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const morgan = require('morgan');
const dotenv = require('dotenv');
const errorHandler = require('./middleware/errorHandler');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Configure CORS (production domains + local development)
const defaultOrigins = [
  'https://jentech.co.in',
  'https://www.jentech.co.in',
  'http://jentech.co.in',
  'http://www.jentech.co.in',
  'https://api.jentech.co.in',
  'http://api.jentech.co.in',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  `http://localhost:${PORT}`,
];

const envOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim().replace(/\/$/, ''))
  : [];

const allowedOrigins = Array.from(new Set([...defaultOrigins, ...envOrigins]));

function isOriginAllowed(origin) {
  if (!origin) return true;
  const cleanOrigin = origin.replace(/\/$/, '');
  if (allowedOrigins.includes(cleanOrigin)) return true;
  try {
    const url = new URL(cleanOrigin);
    if (url.hostname === 'jentech.co.in' || url.hostname.endsWith('.jentech.co.in')) {
      return true;
    }
  } catch (err) {}
  return false;
}

app.use((req, res, next) => {
  const hostOrigin = req.headers.host ? `${req.protocol}://${req.headers.host}` : null;
  cors({
    origin: (reqOrigin, callback) => {
      if (!reqOrigin) return callback(null, true);
      if (hostOrigin && reqOrigin === hostOrigin) return callback(null, true);
      if (isOriginAllowed(reqOrigin) || process.env.NODE_ENV !== 'production') {
        return callback(null, true);
      }
      return callback(new Error(`CORS policy: Origin ${reqOrigin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
  })(req, res, next);
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('dev'));
}

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    system: 'JEN TECH UPVC Window Billing & Quotation Management System',
    timestamp: new Date().toISOString(),
  });
});

// Mount Routes
app.use('/api/auth', require('./routes/authRoutes'));
app.use('/api/customers', require('./routes/customerRoutes'));
app.use('/api/profiles', require('./routes/profileRoutes'));
app.use('/api/window-types', require('./routes/windowTypeRoutes'));
app.use('/api/additional-charges', require('./routes/additionalChargeRoutes'));
app.use('/api/quotations', require('./routes/quotationRoutes'));
app.use('/api/invoices', require('./routes/invoiceRoutes'));
app.use('/api/settings', require('./routes/settingsRoutes'));
app.use('/api/dashboard', require('./routes/dashboardRoutes'));
app.use('/api/users', require('./routes/userRoutes'));
app.use('/api/calculator', require('./routes/calculatorRoutes'));
app.use('/api/customer-reports', require('./routes/customerReportRoutes'));
app.use('/api/way-bills', require('./routes/wayBillRoutes'));

// API 404 handler
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, message: `Route ${req.originalUrl} not found` });
});

// Serve built frontend in unified production deployment if dist exists
const frontendDistPath = path.resolve(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDistPath)) {
  app.use(express.static(frontendDistPath));
  app.get(/^\/(?!api).*/, (req, res) => {
    res.sendFile(path.join(frontendDistPath, 'index.html'));
  });
}

// 404 handler for non-API routes when frontend dist isn't present
app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route ${req.originalUrl} not found` });
});

// Central error handler
app.use(errorHandler);

if (process.env.NODE_ENV !== 'test') {
  const { pool } = require('./config/db');
  // Ensure customers.mobile_number allows NULL and quotations has GST columns
  pool.query('ALTER TABLE customers ALTER COLUMN mobile_number DROP NOT NULL').catch(() => {});
  pool.query("UPDATE company_settings SET company_name = 'JEN TECH' WHERE company_name ILIKE '%Glazing Systems%'").catch(() => {});
  pool.query("UPDATE window_types SET default_panels = REPLACE(default_panels, 'Panel', 'Shutter'), panel_options = REPLACE(panel_options::text, 'Panel', 'Shutter')::jsonb WHERE default_panels ILIKE '%Panel%' OR panel_options::text ILIKE '%Panel%'").catch(() => {});
  pool.query('ALTER TABLE customer_reports ADD COLUMN IF NOT EXISTS phone_number VARCHAR(30)').catch(() => {});
  pool.query(`
    CREATE TABLE IF NOT EXISTS customer_report_installments (
      id SERIAL PRIMARY KEY,
      customer_report_id INT NOT NULL REFERENCES customer_reports(id) ON DELETE CASCADE,
      installment_number INT NOT NULL DEFAULT 1,
      amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
      payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
      payment_mode VARCHAR(50) DEFAULT 'Cash / UPI',
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `).catch(() => {});
  pool.query(`
    ALTER TABLE quotations
      ADD COLUMN IF NOT EXISTS is_gst_applied BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS taxable_amount NUMERIC(14, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(14, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC(14, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC(14, 2) DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS igst_amount NUMERIC(14, 2) DEFAULT 0.00
  `).catch(() => {});

  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 JEN TECH Backend API Server running on port ${PORT}`);
    console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`🔗 Health Check: http://localhost:${PORT}/api/health`);
    console.log(`=======================================================`);
  });
}

module.exports = app;
