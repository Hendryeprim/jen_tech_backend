const { query } = require('../config/db');

let installmentsTableReady = false;
async function ensureInstallmentsTable() {
  if (installmentsTableReady) return;
  await query(`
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
  `);
  installmentsTableReady = true;
}

async function recalculateReportFromInstallments(reportId) {
  const repRes = await query('SELECT * FROM customer_reports WHERE id = $1', [reportId]);
  if (repRes.rows.length === 0) return null;
  const rep = repRes.rows[0];

  const sumRes = await query(
    'SELECT COALESCE(SUM(amount), 0) AS total_paid FROM customer_report_installments WHERE customer_report_id = $1',
    [reportId]
  );
  const totalPaid = parseFloat(sumRes.rows[0].total_paid) || 0;
  const totalAmt = parseFloat(rep.total_amount) || 0;
  const advAmt = parseFloat(rep.advance_amount) || 0;
  const newBalance = Math.max(0, totalAmt - advAmt - totalPaid);

  let newStatus = 'Pending';
  if (newBalance <= 0 && totalAmt > 0) {
    newStatus = 'Paid';
  } else if (advAmt > 0 || totalPaid > 0) {
    newStatus = 'Partially Paid';
  }

  const updated = await query(
    `UPDATE customer_reports
     SET paid_amount = $1, balance_amount = $2, payment_status = $3, updated_at = CURRENT_TIMESTAMP
     WHERE id = $4
     RETURNING *`,
    [totalPaid, newBalance, newStatus, reportId]
  );
  return updated.rows[0];
}

// List all customer report entries with search, sorting, and aggregate summary
async function getCustomerReports(req, res, next) {
  try {
    await ensureInstallmentsTable();
    const { search, limit = 100, offset = 0 } = req.query;
    let sql = `
      SELECT cr.*, COALESCE(NULLIF(cr.phone_number, ''), c.mobile_number) AS phone_number
      FROM customer_reports cr
      LEFT JOIN customers c ON cr.customer_id = c.id
    `;
    const params = [];

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      sql += ` WHERE (cr.customer_name ILIKE $1 OR cr.notes ILIKE $1 OR cr.phone_number ILIKE $1 OR c.mobile_number ILIKE $1)`;
    }

    sql += ` ORDER BY cr.id ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit, 10), parseInt(offset, 10));

    const result = await query(sql, params);

    const reportIds = result.rows.map((r) => r.id);
    const installmentsByReport = {};
    if (reportIds.length > 0) {
      const instRes = await query(
        `SELECT * FROM customer_report_installments
         WHERE customer_report_id = ANY($1::int[])
         ORDER BY installment_number ASC, id ASC`,
        [reportIds]
      );
      for (const inst of instRes.rows) {
        if (!installmentsByReport[inst.customer_report_id]) {
          installmentsByReport[inst.customer_report_id] = [];
        }
        installmentsByReport[inst.customer_report_id].push(inst);
      }
    }

    const rowsWithInstallments = result.rows.map((r) => ({
      ...r,
      installments: installmentsByReport[r.id] || [],
    }));

    // Get overall KPI aggregates
    let aggSql = `
      SELECT 
        COUNT(*) AS total_count,
        COALESCE(SUM(cr.sqf), 0) AS total_sqf,
        COALESCE(SUM(cr.total_amount), 0) AS grand_total_amount,
        COALESCE(SUM(cr.advance_amount), 0) AS grand_advance_amount,
        COALESCE(SUM(cr.paid_amount), 0) AS grand_paid_amount,
        COALESCE(SUM(cr.balance_amount), 0) AS grand_balance_amount
      FROM customer_reports cr
      LEFT JOIN customers c ON cr.customer_id = c.id
    `;
    const aggParams = [];
    if (search && search.trim()) {
      aggParams.push(`%${search.trim()}%`);
      aggSql += ` WHERE (cr.customer_name ILIKE $1 OR cr.notes ILIKE $1 OR cr.phone_number ILIKE $1 OR c.mobile_number ILIKE $1)`;
    }
    const aggResult = await query(aggSql, aggParams);

    res.json({
      success: true,
      data: rowsWithInstallments,
      summary: aggResult.rows[0],
      total: parseInt(aggResult.rows[0].total_count, 10),
    });
  } catch (err) {
    next(err);
  }
}

// Get single report entry
async function getCustomerReportById(req, res, next) {
  try {
    const { id } = req.params;
    const result = await query('SELECT * FROM customer_reports WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Report entry not found.' });
    }
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    next(err);
  }
}

// Create new customer report entry
async function createCustomerReport(req, res, next) {
  try {
    await ensureInstallmentsTable();
    const {
      customer_name,
      phone_number,
      sqf = 0,
      total_amount = 0,
      advance_amount = 0,
      paid_amount = 0,
      balance_amount,
      entry_date,
      payment_status,
      notes,
      quotation_id,
      invoice_id,
      customer_id,
    } = req.body;

    if (!customer_name || !customer_name.trim()) {
      return res.status(400).json({ success: false, message: 'Customer Name is required.' });
    }

    const parsedSqf = parseFloat(sqf) || 0;
    const parsedTotal = parseFloat(total_amount) || 0;
    const parsedAdvance = parseFloat(advance_amount) || 0;
    const parsedPaid = parseFloat(paid_amount) || 0;
    
    // Auto calculate balance if not explicitly provided
    const calculatedBalance =
      balance_amount !== undefined && balance_amount !== null && balance_amount !== ''
        ? parseFloat(balance_amount)
        : Math.max(0, parsedTotal - parsedAdvance - parsedPaid);

    // Auto determine payment status
    let status = payment_status;
    if (!status) {
      if (calculatedBalance <= 0 && parsedTotal > 0) {
        status = 'Paid';
      } else if (parsedAdvance > 0 || parsedPaid > 0) {
        status = 'Partially Paid';
      } else {
        status = 'Pending';
      }
    }

    const insertSql = `
      INSERT INTO customer_reports (
        customer_name, phone_number, sqf, total_amount, advance_amount, paid_amount, balance_amount,
        entry_date, payment_status, notes, quotation_id, invoice_id, customer_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, CURRENT_DATE), $9, $10, $11, $12, $13)
      RETURNING *
    `;

    const result = await query(insertSql, [
      customer_name.trim(),
      phone_number ? String(phone_number).trim() : null,
      parsedSqf,
      parsedTotal,
      parsedAdvance,
      parsedPaid,
      calculatedBalance,
      entry_date || null,
      status,
      notes || null,
      quotation_id || null,
      invoice_id || null,
      customer_id || null,
    ]);

    const createdRow = result.rows[0];

    // If an initial paid amount was entered, record it as Installment #1 so future installments add onto it
    if (parsedPaid > 0) {
      await query(
        `INSERT INTO customer_report_installments (customer_report_id, installment_number, amount, payment_date, payment_mode, notes)
         VALUES ($1, 1, $2, COALESCE($3::date, CURRENT_DATE), 'Cash / UPI', '1st Installment')`,
        [createdRow.id, parsedPaid, entry_date || null]
      );
    }

    res.status(201).json({
      success: true,
      message: 'Customer report entry created successfully.',
      data: createdRow,
    });
  } catch (err) {
    next(err);
  }
}

// Update existing report entry
async function updateCustomerReport(req, res, next) {
  try {
    const { id } = req.params;
    const {
      customer_name,
      phone_number,
      sqf,
      total_amount,
      advance_amount,
      paid_amount,
      balance_amount,
      entry_date,
      payment_status,
      notes,
    } = req.body;

    const existing = await query('SELECT * FROM customer_reports WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Report entry not found.' });
    }

    const row = existing.rows[0];
    const newName = customer_name !== undefined ? customer_name.trim() : row.customer_name;
    const newSqf = sqf !== undefined ? parseFloat(sqf) || 0 : row.sqf;
    const newTotal = total_amount !== undefined ? parseFloat(total_amount) || 0 : row.total_amount;
    const newAdvance = advance_amount !== undefined ? parseFloat(advance_amount) || 0 : row.advance_amount;
    const newPaid = paid_amount !== undefined ? parseFloat(paid_amount) || 0 : row.paid_amount;
    
    let newBalance;
    if (balance_amount !== undefined && balance_amount !== null && balance_amount !== '') {
      newBalance = parseFloat(balance_amount);
    } else {
      newBalance = Math.max(0, newTotal - newAdvance - newPaid);
    }

    let newStatus = payment_status || row.payment_status;
    if (!payment_status) {
      if (newBalance <= 0 && newTotal > 0) {
        newStatus = 'Paid';
      } else if (newAdvance > 0 || newPaid > 0) {
        newStatus = 'Partially Paid';
      } else {
        newStatus = 'Pending';
      }
    }

    const updateSql = `
      UPDATE customer_reports SET
        customer_name = $1,
        phone_number = $2,
        sqf = $3,
        total_amount = $4,
        advance_amount = $5,
        paid_amount = $6,
        balance_amount = $7,
        entry_date = COALESCE($8::date, entry_date),
        payment_status = $9,
        notes = $10,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $11
      RETURNING *
    `;

    const result = await query(updateSql, [
      newName,
      phone_number !== undefined ? (phone_number ? String(phone_number).trim() : null) : row.phone_number,
      newSqf,
      newTotal,
      newAdvance,
      newPaid,
      newBalance,
      entry_date || null,
      newStatus,
      notes !== undefined ? notes : row.notes,
      id,
    ]);

    res.json({
      success: true,
      message: 'Report entry updated successfully.',
      data: result.rows[0],
    });
  } catch (err) {
    next(err);
  }
}

// Delete entry
async function deleteCustomerReport(req, res, next) {
  try {
    const { id } = req.params;
    const result = await query('DELETE FROM customer_reports WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Report entry not found.' });
    }
    res.json({ success: true, message: 'Report entry deleted successfully.' });
  } catch (err) {
    next(err);
  }
}

// Auto import / sync from existing Quotations and Invoices
async function syncFromQuotations(req, res, next) {
  try {
    // Fetch quotations with total running sqft and final amount
    const quotes = await query(`
      SELECT 
        q.id AS quotation_id,
        q.customer_id,
        c.customer_name,
        c.mobile_number,
        q.quotation_number,
        q.final_amount,
        COALESCE(SUM(qi.width_feet * qi.height_feet * qi.quantity), 0) AS total_sqft
      FROM quotations q
      LEFT JOIN customers c ON q.customer_id = c.id
      LEFT JOIN quotation_items qi ON qi.quotation_id = q.id
      GROUP BY q.id, c.customer_name, c.mobile_number
      ORDER BY q.id ASC
    `);

    let importedCount = 0;
    for (const q of quotes.rows) {
      // Check if already in customer_reports
      const check = await query('SELECT id FROM customer_reports WHERE quotation_id = $1', [q.quotation_id]);
      if (check.rows.length === 0 && q.customer_name) {
        await query(`
          INSERT INTO customer_reports (
            customer_name, phone_number, sqf, total_amount, advance_amount, paid_amount, balance_amount,
            notes, quotation_id, customer_id
          ) VALUES ($1, $2, $3, $4, 0, 0, $4, $5, $6, $7)
        `, [
          q.customer_name,
          q.mobile_number || null,
          parseFloat(q.total_sqft).toFixed(2),
          q.final_amount,
          `Imported from Quotation #${q.quotation_number}`,
          q.quotation_id,
          q.customer_id,
        ]);
        importedCount++;
      }
    }

    res.json({
      success: true,
      message: `Imported ${importedCount} records from existing quotations.`,
      importedCount,
    });
  } catch (err) {
    next(err);
  }
}

// Add an installment payment to a customer report entry
async function addInstallment(req, res, next) {
  try {
    await ensureInstallmentsTable();
    const { id } = req.params;
    const { amount, payment_date, payment_mode = 'Cash / UPI', notes } = req.body;

    const parsedAmt = parseFloat(amount);
    if (!(parsedAmt > 0)) {
      return res.status(400).json({ success: false, message: 'Valid installment amount (> 0) is required.' });
    }

    const repCheck = await query('SELECT * FROM customer_reports WHERE id = $1', [id]);
    if (repCheck.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Report entry not found.' });
    }
    const existingRep = repCheck.rows[0];

    const countRes = await query(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(installment_number), 0) AS max_num FROM customer_report_installments WHERE customer_report_id = $1',
      [id]
    );
    const existingCount = parseInt(countRes.rows[0].cnt, 10) || 0;
    let nextNum = (parseInt(countRes.rows[0].max_num, 10) || 0) + 1;

    // Preserve any prior paid_amount as Installment #1 before adding the new installment
    const priorPaid = parseFloat(existingRep.paid_amount) || 0;
    if (existingCount === 0 && priorPaid > 0) {
      await query(
        `INSERT INTO customer_report_installments (customer_report_id, installment_number, amount, payment_date, payment_mode, notes)
         VALUES ($1, 1, $2, COALESCE($3::date, CURRENT_DATE), 'Cash / UPI', '1st Installment')`,
        [id, priorPaid, existingRep.entry_date || null]
      );
      nextNum = 2;
    }

    const instRes = await query(
      `INSERT INTO customer_report_installments (customer_report_id, installment_number, amount, payment_date, payment_mode, notes)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6)
       RETURNING *`,
      [id, nextNum, parsedAmt, payment_date || null, payment_mode || 'Cash / UPI', notes || null]
    );

    const updatedReport = await recalculateReportFromInstallments(id);

    res.status(201).json({
      success: true,
      message: `Installment #${nextNum} saved successfully.`,
      installment: instRes.rows[0],
      data: updatedReport,
    });
  } catch (err) {
    next(err);
  }
}

// Delete an installment payment
async function deleteInstallment(req, res, next) {
  try {
    await ensureInstallmentsTable();
    const { id, installmentId } = req.params;

    const delRes = await query(
      'DELETE FROM customer_report_installments WHERE id = $1 AND customer_report_id = $2 RETURNING id',
      [installmentId, id]
    );
    if (delRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Installment not found.' });
    }

    const updatedReport = await recalculateReportFromInstallments(id);

    res.json({
      success: true,
      message: 'Installment deleted and balance recalculated.',
      data: updatedReport,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getCustomerReports,
  getCustomerReportById,
  createCustomerReport,
  updateCustomerReport,
  deleteCustomerReport,
  syncFromQuotations,
  addInstallment,
  deleteInstallment,
};

