/**
 * ClearRecon Companion Google Sheets Add-on
 * Connects highlighted Google Sheets AP Ledger tabs to the live deterministic ClearRecon Worker API,
 * writes color-coded match statuses back to Ledger rows, creates a penny-verified "ClearRecon — Missing & Disputed"
 * audit sheet, and generates shareable vendor dispute links.
 *
 * @OnlyCurrentDoc
 */

var CLEARRECON_API_BASE = 'https://clearrecon.nitin-sngwn.workers.dev';
var AUDIT_TAB_NAME = 'ClearRecon — Missing & Disputed';

function onInstall(e) {
  onOpen(e);
}

function onOpen(e) {
  SpreadsheetApp.getUi()
    .createAddonMenu()
    .addItem('Open AP Statement Reconciliation Sidebar', 'showClearReconSidebar')
    .addItem('Insert Sample DHL Xero Ledger Tab for Demo', 'populateSampleLedgerSheet')
    .addToUi();
}

function onHomepage(e) {
  var card = CardService.newCardBuilder()
    .setHeader(
      CardService.newCardHeader()
        .setTitle('ClearRecon AP Reconciliation')
        .setSubtitle('Penny-exact vendor statement matching inside Google Sheets')
    )
    .addSection(
      CardService.newCardSection()
        .addWidget(
          CardService.newTextParagraph().setText(
            'Select your Accounts Payable ledger tab (Xero, QuickBooks, Tally, Zoho Books, or custom columns) and launch the reconciliation sidebar to match vendor PDF/CSV statements to the exact cent.'
          )
        )
        .addWidget(
          CardService.newTextButton()
            .setText('Launch Reconciliation Sidebar on Active Sheet')
            .setTextButtonStyle(CardService.TextButtonStyle.FILLED)
            .setOnClickAction(CardService.newAction().setFunctionName('openSidebarFromCard'))
        )
    )
    .build();
  return card;
}

function openSidebarFromCard() {
  showClearReconSidebar();
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText('Opened ClearRecon sidebar in Google Sheets.'))
    .build();
}

function showClearReconSidebar() {
  var html = HtmlService.createHtmlOutputFromFile('Sidebar')
    .setTitle('ClearRecon — Supplier Reconciliation');
  SpreadsheetApp.getUi().showSidebar(html);
}

function getOrCreateWorkspaceId_() {
  var props = PropertiesService.getUserProperties();
  var wsId = props.getProperty('CLEARRECON_WORKSPACE_ID');
  if (!wsId) {
    wsId = 'gs_' + Utilities.getUuid().replace(/-/g, '').slice(0, 20);
    props.setProperty('CLEARRECON_WORKSPACE_ID', wsId);
  }
  return wsId;
}

/**
 * Reports active worksheet name and detected row count so the sidebar shows exact user context.
 */
function inspectActiveSheetSelection() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet();
  var activeRange = sheet.getActiveRange();
  var useHighlight = activeRange && activeRange.getNumRows() >= 2 && activeRange.getNumColumns() >= 2;
  var totalRows = useHighlight ? activeRange.getNumRows() : sheet.getLastRow();

  return {
    sheetName: sheet.getName(),
    mode: useHighlight ? 'HIGHLIGHTED_RANGE' : 'FULL_ACTIVE_TAB',
    rangeA1: useHighlight ? activeRange.getA1Notation() : ('A1:' + sheet.getLastColumn() + ':' + totalRows),
    dataRowsCount: Math.max(0, totalRows - 1),
    workspaceId: getOrCreateWorkspaceId_()
  };
}

/**
 * Inserts a realistic 9-row DHL Xero AP Ledger tab so bookkeepers can test the full workflow in 5 seconds.
 */
function populateSampleLedgerSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabName = 'DHL AP Ledger (Demo)';
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
  } else {
    sheet.clear();
  }

  var demoRows = [
    ['*ContactName', '*InvoiceNumber', '*InvoiceDate', '*DueDate', 'Type', 'Total', 'Currency', 'Description'],
    ['DHL Express Global', '842', '2026-11-03', '2026-12-03', 'ACCPAY', '1250.00', 'USD', 'Air freight batch 42'],
    ['DHL Express Global', 'INV-00851', '2026-11-06', '2026-12-06', 'ACCPAY', '680.00', 'USD', 'Customs brokerage'],
    ['DHL Express Global', '854', '2026-11-08', '2026-12-08', 'ACCPAY', '450.00', 'USD', 'Cold-chain courier'],
    ['DHL Express Global', 'PAY-851', '2026-11-11', '2026-11-11', 'ACCPAYPAYMENT', '-680.00', 'USD', 'Batch payment alloc INV-00851'],
    ['DHL Express Global', 'PAY-854', '2026-11-11', '2026-11-11', 'ACCPAYPAYMENT', '-450.00', 'USD', 'Batch payment alloc INV-00854'],
    ['DHL Express Global', 'INV-00870', '2026-11-14', '2026-12-14', 'ACCPAY', '1500.00', 'USD', 'EU-US pallet express'],
    ['DHL Express Global', 'PMT-9904', '2026-11-17', '2026-11-17', 'ACCPAYPAYMENT', '-1500.00', 'USD', 'Full wire sent for INV-00870'],
    ['DHL Express Global', 'INV-00819', '2026-11-23', '2026-12-23', 'ACCPAY', '640.00', 'USD', 'Keyed from paper invoice (transposed 891->819)'],
    ['DHL Express Global', 'ACH-1130', '2026-11-29', '2026-11-29', 'ACCPAYPAYMENT', '-720.00', 'USD', 'Month-end ACH payment run']
  ];

  sheet.getRange(1, 1, demoRows.length, demoRows[0].length).setValues(demoRows);
  sheet.getRange(1, 1, 1, demoRows[0].length).setFontWeight('bold').setBackground('#e2e8f0');
  sheet.setFrozenRows(1);
  sheet.autoResizeColumns(1, demoRows[0].length);
  ss.setActiveSheet(sheet);

  return inspectActiveSheetSelection();
}

function rowsToCsv_(rows) {
  return rows
    .map(function (row) {
      return row
        .map(function (cell) {
          var s = cell === null || cell === undefined ? '' : String(cell);
          if (s.indexOf(',') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1) {
            return '"' + s.replace(/"/g, '""') + '"';
          }
          return s;
        })
        .join(',');
    })
    .join('\n');
}

function formatCentsLocal_(cents, currency) {
  var sign = cents < 0 ? '-' : '';
  var abs = Math.abs(Math.round(cents));
  var whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  var rem = ('0' + (abs % 100)).slice(-2);
  var sym = currency === 'GBP' ? '£' : currency === 'EUR' ? '€' : currency === 'INR' ? '₹' : '$';
  return sign + sym + whole + '.' + rem;
}

/**
 * Main Google Sheets Reconciliation Action:
 * 1. Reads highlighted cells or full active AP Ledger sheet (excluding previous ClearRecon status columns).
 * 2. Calls live https://clearrecon.nitin-sngwn.workers.dev/api/v1/reconcile.
 * 3. Writes color-coded statuses back onto the Ledger tab and builds the "ClearRecon — Missing & Disputed" audit tab.
 */
function reconcileActiveSheetWithStatement(payload) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getActiveSheet();
  if (sheet.getName() === AUDIT_TAB_NAME) {
    throw new Error(
      'You currently have the "' + AUDIT_TAB_NAME + '" output tab selected. Switch to your AP Ledger tab first so ClearRecon reads your ledger transactions.'
    );
  }

  var activeRange = sheet.getActiveRange();
  var useHighlight = activeRange && activeRange.getNumRows() >= 2 && activeRange.getNumColumns() >= 3;
  var sourceRange = useHighlight ? activeRange : sheet.getDataRange();
  var rawValues = sourceRange.getDisplayValues();

  if (!rawValues || rawValues.length < 2) {
    throw new Error(
      'The selected sheet has fewer than 2 rows. Highlight your AP Ledger rows (including headers) or click "Insert Sample DHL Demo Tab" first.'
    );
  }

  // Strip previously written ClearRecon writeback columns so re-runs stay idempotent
  var headers = rawValues[0];
  var keepColCount = headers.length;
  for (var c = 0; c < headers.length; c++) {
    if (String(headers[c]).indexOf('ClearRecon ') === 0) {
      keepColCount = c;
      break;
    }
  }

  var cleanRows = rawValues.map(function (r) {
    return r.slice(0, keepColCount);
  });

  var ledgerCsv = rowsToCsv_(cleanRows);
  var wsId = getOrCreateWorkspaceId_();

  var requestBody = {
    vendorName: payload.vendorName || 'Supplier',
    currency: payload.currency || 'USD',
    statementCutoffDate: payload.statementCutoffDate || undefined,
    statementCsv: payload.inputMode === 'RAW_TEXT' ? undefined : payload.statementText,
    statementRawText: payload.inputMode === 'RAW_TEXT' ? payload.statementText : undefined,
    ledgerCsv: ledgerCsv,
    isDemo: Boolean(payload.isDemo)
  };

  var response = UrlFetchApp.fetch(CLEARRECON_API_BASE + '/api/v1/reconcile', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Workspace-Id': wsId },
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  });

  var statusCode = response.getResponseCode();
  var data = JSON.parse(response.getContentText());
  if (statusCode >= 400 || !data.ok) {
    throw new Error(data.message || data.error || ('ClearRecon API returned HTTP ' + statusCode));
  }

  writeStatusColumnsToLedgerSheet_(sheet, sourceRange, keepColCount, cleanRows.length, data.result);
  writeMissingAndDisputedTab_(ss, data.result);

  return {
    sessionId: data.sessionId,
    result: data.result,
    entitlement: data.entitlement,
    auditTabName: AUDIT_TAB_NAME
  };
}

function writeStatusColumnsToLedgerSheet_(sheet, sourceRange, startColOffset, numRows, result) {
  var startRow = sourceRange.getRow();
  var statusCol = sourceRange.getColumn() + startColOffset;

  // Map ledger row index (`led-1`, `led-2`, ...) to match/exception status
  var rowLookup = {};
  (result.matches || []).forEach(function (m) {
    (m.ledgerLineIds || []).forEach(function (lid) {
      var label = m.varianceCents === 0 ? ('MATCHED (' + m.pass + ')') : ('VARIANCE (' + m.discrepancyKind + ')');
      if (m.autoResolvedByRule) {
        label = 'AUTO WRITE-OFF → ' + m.autoResolvedByRule.account;
      }
      rowLookup[lid] = {
        status: label,
        note: m.explanation,
        bg: m.varianceCents === 0 || m.autoResolvedByRule ? '#ecfdf5' : '#fffbeb'
      };
    });
  });

  (result.unmatched || []).forEach(function (u) {
    if (u.side === 'LEDGER' && u.line && u.line.id) {
      rowLookup[u.line.id] = {
        status: u.withinCutoffRule ? (u.kind + ' (WITHIN CUTOFF RULE)') : u.kind,
        note: u.recommendedAction,
        bg: u.kind === 'PAYMENT_IN_TRANSIT' ? '#fffbeb' : '#fef2f2'
      };
    }
  });

  var outValues = [['ClearRecon Status', 'ClearRecon Audit Explanation']];
  var outBgs = [['#0f172a', '#0f172a']];

  for (var i = 1; i < numRows; i++) {
    var ledId = 'led-' + i;
    var hit = rowLookup[ledId];
    if (hit) {
      outValues.push([hit.status, hit.note]);
      outBgs.push([hit.bg, hit.bg]);
    } else {
      outValues.push(['SKIPPED / ZERO ROW', 'Row had zero or non-transaction amount']);
      outBgs.push(['#f8fafc', '#f8fafc']);
    }
  }

  var writeRange = sheet.getRange(startRow, statusCol, numRows, 2);
  writeRange.setValues(outValues);
  writeRange.setBackgrounds(outBgs);
  sheet.getRange(startRow, statusCol, 1, 2).setFontColor('#ffffff').setFontWeight('bold');
  sheet.autoResizeColumn(statusCol);
  sheet.autoResizeColumn(statusCol + 1);
}

function writeMissingAndDisputedTab_(ss, result) {
  var auditSheet = ss.getSheetByName(AUDIT_TAB_NAME);
  if (!auditSheet) {
    auditSheet = ss.insertSheet(AUDIT_TAB_NAME);
  } else {
    auditSheet.clear();
  }

  var bp = result.balanceProof;
  var ccy = result.currency;

  var summaryRows = [
    ['ClearRecon Penny-Exact Statement Audit — ' + result.vendorName, 'As of ' + result.statementCutoffDate, '', '', '', ''],
    ['Shareable Supplier Dispute Packet URL:', 'Click "Create Supplier Dispute Link" in sidebar to populate', '', '', '', ''],
    ['Statement Closing Balance', formatCentsLocal_(bp.statementClosingCents, ccy), 'AP Ledger Balance', formatCentsLocal_(bp.ledgerClosingCents, ccy), 'Net Balance Gap', formatCentsLocal_(bp.targetGapCents, ccy)],
    ['Missing Invoices (+)', formatCentsLocal_(bp.missingInvoicesCents, ccy), 'Duplicate Charges (+)', formatCentsLocal_(bp.duplicateChargesCents, ccy), 'Unapplied Credits (-)', formatCentsLocal_(bp.unappliedCreditsCents, ccy)],
    ['Payments in Transit (+)', formatCentsLocal_(bp.paymentsInTransitCents, ccy), 'Line Amount Variances', formatCentsLocal_(bp.amountVariancesCents, ccy), 'Penny Proof Diff', bp.isPennyExact ? '$0.00 (VERIFIED)' : formatCentsLocal_(bp.unexplainedDiffCents, ccy)],
    ['', '', '', '', '', ''],
    ['Document Reference', 'Side', 'Exception / Discrepancy Type', 'Date', 'Amount / Variance', 'Recommended Bookkeeper Action']
  ];

  var exceptionRows = [];
  (result.unmatched || []).forEach(function (u) {
    exceptionRows.push([
      u.line.reference,
      u.side,
      u.kind,
      u.line.date,
      formatCentsLocal_(u.line.amountCents, ccy),
      u.recommendedAction
    ]);
  });

  (result.matches || []).forEach(function (m) {
    if (m.varianceCents !== 0) {
      var ref = (m.statementLines && m.statementLines[0] && m.statementLines[0].reference) || m.id;
      var dt = (m.statementLines && m.statementLines[0] && m.statementLines[0].date) || result.statementCutoffDate;
      exceptionRows.push([
        ref,
        'MATCHED_VARIANCE',
        m.discrepancyKind,
        dt,
        formatCentsLocal_(m.varianceCents, ccy),
        m.explanation
      ]);
    }
  });

  if (exceptionRows.length === 0) {
    exceptionRows.push(['—', '—', 'ALL_RECONCILED', result.statementCutoffDate, '$0.00', 'Every vendor statement line matched your AP ledger to the penny.']);
  }

  var allRows = summaryRows.concat(exceptionRows);
  auditSheet.getRange(1, 1, allRows.length, 6).setValues(allRows);
  auditSheet.getRange(1, 1, 1, 6).setFontWeight('bold').setBackground('#0f172a').setFontColor('#ffffff');
  auditSheet.getRange(7, 1, 1, 6).setFontWeight('bold').setBackground('#e2e8f0');
  auditSheet.getRange(5, 6).setBackground(bp.isPennyExact ? '#ecfdf5' : '#fef2f2').setFontWeight('bold');
  auditSheet.setFrozenRows(7);
  auditSheet.autoResizeColumns(1, 6);
}

/**
 * Generates a read-only supplier dispute & missing-PDF request packet URL and writes it into cell B2 of the audit tab.
 */
function generateDisputeLinkFromSheets(sessionId, companyName) {
  var wsId = getOrCreateWorkspaceId_();
  var response = UrlFetchApp.fetch(CLEARRECON_API_BASE + '/api/v1/disputes', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Workspace-Id': wsId },
    payload: JSON.stringify({
      sessionId: sessionId,
      companyName: companyName || SpreadsheetApp.getActiveSpreadsheet().getName()
    }),
    muteHttpExceptions: true
  });

  var data = JSON.parse(response.getContentText());
  if (response.getResponseCode() >= 400 || !data.ok) {
    throw new Error(data.error || 'Could not generate shareable supplier dispute link.');
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var auditSheet = ss.getSheetByName(AUDIT_TAB_NAME);
  if (auditSheet) {
    auditSheet.getRange('B2').setValue(data.shareUrl).setFontColor('#1d4ed8').setFontWeight('bold');
  }

  return {
    shareToken: data.shareToken,
    shareUrl: data.shareUrl
  };
}

/**
 * Sends an AI Exception Co-Pilot question or vendor tolerance rule straight from Google Sheets and refreshes tabs!
 */
function steerRulesFromSheets(sessionId, message) {
  var wsId = getOrCreateWorkspaceId_();
  var response = UrlFetchApp.fetch(CLEARRECON_API_BASE + '/api/v1/chat', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Workspace-Id': wsId },
    payload: JSON.stringify({
      sessionId: sessionId,
      message: message
    }),
    muteHttpExceptions: true
  });

  var data = JSON.parse(response.getContentText());
  if (response.getResponseCode() >= 400 || !data.ok) {
    throw new Error(data.error || 'Co-Pilot could not process vendor rule.');
  }

  if (data.updatedResult) {
    writeMissingAndDisputedTab_(SpreadsheetApp.getActiveSpreadsheet(), data.updatedResult);
  }

  return data;
}
