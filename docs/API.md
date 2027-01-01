# SARTHI Invoicing API

Made from the endpoint declarations: do not edit by hand. After changing an endpoint run `npm run docs:api` in `invoice_api`.

Every path starts with `/api/v1`. Sign in with `POST /auth/login` and send `Authorization: Bearer <token>`. Answers are
`{ success, status, message, data, meta? }`; errors have `error: { code, requestId, details? }` (401 not signed in, 403 no permission,
404 no such record, 409 not possible in its state or a duplicate, 422 every invalid field listed, 503 try again). The fields of each
request are in the interactive documentation at `/api/v1/docs` (on by default outside production; `API_DOCS=true` switches it on).

## Access: sign-in

| Method | Path | Permission | What it does |
|---|---|---|---|
| POST | `/auth/login` | Public | Signs in with email and password |
| POST | `/auth/logout` | Any signed-in user | Records that the user signed out; the panel then forgets the token |
| GET | `/auth/me` | Any signed-in user | The signed-in user, role and permissions |
| POST | `/auth/change-password` | Any signed-in user | Changes the own password; other sessions end |
| GET | `/permissions` | Any signed-in user | The catalogue of permissions by module (for the role editor) |

## Access: users, roles, audit

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/roles` | `users_roles.view` | Every role with its permissions |
| POST | `/roles` | `users_roles.create` | Creates a role with permissions |
| PATCH | `/roles/:id` | `users_roles.edit` | Renames a role, changes its permissions, switches it on or off |
| DELETE | `/roles/:id` | `users_roles.delete` | Deletes a role no user has |
| GET | `/users` | `users_roles.view` | Users, paged |
| GET | `/users/:id` | `users_roles.view` | One user |
| POST | `/users` | `users_roles.create` | Creates a user |
| PATCH | `/users/:id` | `users_roles.edit` | Changes a user (name, email, role, status, a new password) |
| DELETE | `/users/:id` | `users_roles.delete` | Deletes a user (kept in history) |
| GET | `/audit-logs` | `audit.view` | The audit log, newest first, with filters |

## Masters: programs, courses and centres

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/programs` | `masters.view` or `batches.view` or `financial_config.view` | Programs, A to Z |
| GET | `/programs/:id` | `masters.view` or `batches.view` | One program |
| POST | `/programs` | `masters.create` | Adds a program |
| PATCH | `/programs/:id` | `masters.edit` | Changes a program, switches it on or off |
| DELETE | `/programs/:id` | `masters.delete` | Deletes a program not in use |
| GET | `/courses` | `masters.view` or `batches.view` or `financial_config.view` | Courses, by program |
| GET | `/courses/:id` | `masters.view` or `batches.view` or `financial_config.view` | One course |
| POST | `/courses` | `masters.create` | Adds a course to a program |
| PATCH | `/courses/:id` | `masters.edit` | Changes a course, switches it on or off |
| DELETE | `/courses/:id` | `masters.delete` | Deletes a course not in use |
| GET | `/centres` | `masters.view` or `batches.view` or `financial_config.view` or `invoices.view` or `payments.view` or `reports.view` or `management_dashboard.view` | Centres, A to Z, with how many batches each has |
| GET | `/centres/:id` | `masters.view` or `batches.view` | One centre |
| POST | `/centres` | `masters.create` | Adds a centre by hand (those of the other system are added by its synchronization) |
| PATCH | `/centres/:id` | `masters.edit` | Changes a centre, switches it on or off. One that comes from the other system can only be switched |
| DELETE | `/centres/:id` | `masters.delete` | Deletes a centre not in use |

## Configuration: Annexure types

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/annexure-types` | `annexure_config.view` or `batches.view` or `financial_config.view` or `milestone_config.view` | The Annexure types |
| POST | `/annexure-types` | `annexure_config.configure` | Adds an Annexure: empty, or like another one, whose rules, wording and payment terms (as a draft) it then starts with |
| PATCH | `/annexure-types/:id` | `annexure_config.configure` | Changes an Annexure type: name, description, status, the rules on its milestones, the wording on the invoice |
| DELETE | `/annexure-types/:id` | `annexure_config.delete` | Deletes an Annexure nothing was ever made with, and its payment terms; any other one can only be switched off |
| GET | `/annexure-types/:id/rows` | `annexure_config.view` or `batches.view` or `financial_config.view` or `milestone_config.view` | The table of an Annexure as its Word file has it (table: null while none was uploaded), each row with the payment terms of its own in use |
| POST | `/annexure-types/:id/table` | `annexure_config.configure` | Takes the table of the Annexure from its Word file, in place of the one before. A row with the same number and programme keeps its payment terms; gone: the rows with payment terms that are not in this file |
| PUT | `/annexure-rows/:id/rates` | `annexure_config.configure` | Corrects the rates of one row of the Annexure table (column: its place in the table, from 0; only columns marked rate), kept in the audit log with the old and new value. They are shown only: no fee, batch or invoice changes. A file uploaded later brings its own again |
| PUT | `/annexure-rows/:id/payment-terms` | `milestone_config.activate` | Sets the payment terms of one row (any conditions, together 100%), in use at once for batches configured from now on; needs milestone_config.configure too. Batches already configured keep theirs |
| DELETE | `/annexure-rows/:id/payment-terms` | `milestone_config.activate` | Takes a row back to the payment terms of the whole Annexure; needs milestone_config.configure too |

## Configuration: milestones

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/milestone-configs` | `milestone_config.view` or `financial_config.view` | Milestone configurations with their milestones |
| GET | `/milestone-configs/:id` | `milestone_config.view` or `financial_config.view` | One milestone configuration, with what stops its activation |
| POST | `/milestone-configs` | `milestone_config.configure` | Creates a draft milestone configuration (next version of its scope) |
| PUT | `/milestone-configs/:id` | `milestone_config.configure` | Replaces a draft (fields and milestones) |
| POST | `/milestone-configs/:id/activate` | `milestone_config.activate` | Activates a draft (totals 100%, Annexure rules); supersede ends an older overlapping version the day before |
| POST | `/milestone-configs/:id/schedule` | `milestone_config.activate` | Changes when each invoice is expected (also: days after the invoice before), as a new version in force from a day. Needs milestone_config.configure too |
| POST | `/milestone-configs/:id/deactivate` | `milestone_config.activate` | Deactivates an active configuration (existing batches keep their terms) |
| POST | `/milestone-configs/:id/new-version` | `milestone_config.configure` | Copies a configuration into a new draft version |
| DELETE | `/milestone-configs/:id` | `milestone_config.configure` | Deletes a draft |

## Configuration: course financials

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/financial-configs` | `financial_config.view` | Course financial configurations (every version), with the rate excluding GST, GST and total |
| GET | `/financial-configs/:id` | `financial_config.view` | One financial configuration |
| POST | `/financial-configs` | `financial_config.configure` | Creates a draft (next version for the course and Annexure) |
| PUT | `/financial-configs/:id` | `financial_config.configure` | Replaces a draft |
| POST | `/financial-configs/:id/activate` | `financial_config.activate` | Activates a draft; no overlap with another active version (supersede ends an older one the day before) |
| POST | `/financial-configs/:id/deactivate` | `financial_config.activate` | Deactivates an active version (existing batches keep their terms) |
| POST | `/financial-configs/:id/new-version` | `financial_config.configure` | Copies a version into a new draft |
| DELETE | `/financial-configs/:id` | `financial_config.configure` | Deletes a draft |

## Batches

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/batches` | `batches.view` | Batches, newest start date first, with their milestones in short |
| GET | `/batches/engagement-order` | `batches.view` | The engagement order to fill in for a batch of this client (none = the default client): the client's, else the last one entered; and the last Batch-wise Order entered, with its date |
| GET | `/batches/:id` | `batches.view` | One batch: its terms, milestones and open API differences |
| POST | `/batches` | `batches.create` | Creates a batch by hand (manual fallback when the API is not available); it starts as a draft |
| PATCH | `/batches/:id` | `batches.edit` | Changes a batch. After approval only the name, centre, approved candidates, dates, client, client PO number / line item and remarks can change, with a reason; once its invoicing is configured also the Annexure, while no invoice is issued (needs financial_config.activate), with the fee its course has under it |
| POST | `/batches/:id/approve` | `batches.approve` | Approves a complete draft; one from the API only once it is configured in Started Courses. Its financial workflow starts at once when the course has an active financial configuration and milestone set on the start date |
| POST | `/batches/:id/cancel` | `batches.cancel` | Cancels a batch, with a reason; it stays in the history |
| DELETE | `/batches/:id` | `batches.delete` | Deletes a draft batch (an approved batch is cancelled instead) |
| POST | `/batches/:id/initialize` | `batches.approve` | Starts the financial workflow of an approved batch whose configurations were missing at approval |
| POST | `/batches/:id/revise-terms` | `financial_config.activate` | Changes the configuration of a batch whose invoicing is already configured, with a reason (new snapshot revision): to another Annexure (invoices already issued are cancelled with it when cancel_invoices names every one of them, which needs invoices.cancel and no payment on them; else only while none is issued), to another row of the Annexure table (null = the terms of the whole Annexure), or to another fee, of this batch alone, with its pricing (needs financial_config.configure); course_fee = back to the fee of its course. The batch keeps its payment terms under the same Annexure and row; newest_terms = take those in force now. engagement_order (needs batches.edit): alone, it leaves the terms as they are. Without either, a batch with a fee of its own keeps it under the same Annexure. Milestones with an invoice keep their terms, unless reissue_invoices names every issued invoice (needs invoices.cancel and invoices.generate, and no payment on them): each is cancelled and a new one issued on the new terms, all or nothing |
| GET | `/batches/:id/history` | `batches.view_history` | Change history of the batch, its milestones, verifications and API differences |
| GET | `/batches/:id/milestones` | `batches.view` | The batch's milestones: expected date, status, invoice quantity and what still blocks invoicing |
| POST | `/batch-milestones/:id/not-eligible` | `verifications.mark_not_eligible` | Marks a milestone Not Eligible (it is no longer counted as receivable), with a reason |
| POST | `/batch-milestones/:id/eligible-again` | `verifications.mark_not_eligible` | Takes back a Not Eligible mark, with a reason |
| GET | `/batch-conflicts` | `batches.view` | API values that differ from the values SARTHI keeps, waiting for review |
| POST | `/batch-conflicts/:id/accept` | `batches.edit` | Takes the API value into the batch |
| POST | `/batch-conflicts/:id/dismiss` | `batches.edit` | Keeps the SARTHI value and closes the difference |

## Placement verification

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/batches/:id/verifications` | `verifications.view` | The placement verifications of the batch, newest first, with documents and figures, and any verification of an earlier kind |
| POST | `/batches/:id/verifications` | `verifications.create` | Submits the placement figures of the batch (one live verification per batch) |
| GET | `/verifications/:id` | `verifications.view` | One verification |
| POST | `/verifications/:id/approve` | `verifications.approve` | Approves a submitted verification |
| POST | `/verifications/:id/reject` | `verifications.reject` | Rejects a submitted verification, with a reason |
| POST | `/verifications/:id/withdraw` | `verifications.create` or `verifications.approve` | Withdraws a verification entered by mistake, with a reason (an approved one needs the approve permission) |
| POST | `/verifications/:id/documents` | `verifications.create` | Adds a document (PDF, PNG, JPG, XLSX, XLS, DOCX, DOC or CSV, at most 10 MB) to a verification waiting for approval |
| DELETE | `/verification-documents/:id` | `verifications.create` | Removes a document from a verification waiting for approval (kept in the history) |
| GET | `/verification-documents/:id/download` | `verifications.view` | Downloads a verification document |

## Purchase orders

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/po-templates` | `po_templates.view` | PO templates, with the active version of each |
| GET | `/po-templates/applicable` | `po_templates.view` or `purchase_orders.generate` | The template version a PO of the batch would use now (null when none applies) |
| POST | `/po-templates` | `po_templates.configure` | Creates a template and its first version (a draft). Scope: an Annexure and / or a program, or both empty for everything |
| GET | `/po-templates/:id` | `po_templates.view` | One template with its versions |
| PATCH | `/po-templates/:id` | `po_templates.configure` | Renames a template (its code and scope never change) |
| DELETE | `/po-templates/:id` | `po_templates.configure` | Removes a template that has no active version (kept for the POs made with it) |
| GET | `/po-templates/:id/history` | `po_templates.view_history` | Activations, deactivations and changes of a template |
| POST | `/po-templates/:id/versions` | `po_templates.configure` | A new draft version, copied from the latest version or from the one given |
| GET | `/po-template-versions/:id` | `po_templates.view` | One template version |
| PUT | `/po-template-versions/:id` | `po_templates.configure` | Replaces the content of a draft version |
| DELETE | `/po-template-versions/:id` | `po_templates.configure` | Deletes a draft version (never activated) |
| POST | `/po-template-versions/:id/activate` | `po_templates.activate` | Activates a version; the version active for the same scope (if any) is deactivated. Recorded |
| POST | `/po-template-versions/:id/deactivate` | `po_templates.activate` | Deactivates the active version (no template then applies to its scope until another is activated). Recorded |
| POST | `/po-template-versions/:id/logo` | `po_templates.configure` | Sets the logo of a draft version (PNG or JPG, at most 2 MB) |
| DELETE | `/po-template-versions/:id/logo` | `po_templates.configure` | Removes the logo of a draft version |
| GET | `/po-template-versions/:id/logo` | `po_templates.view` | The logo of a version |
| GET | `/po-template-versions/:id/preview` | `po_templates.view` | A preview PDF of a version, with example values or those of an approved batch (not stored, not numbered) |
| GET | `/purchase-orders` | `purchase_orders.view` | Purchase orders (PO history), newest first |
| POST | `/batches/:id/purchase-orders` | `purchase_orders.generate` | Generates the PO of an approved batch with the active template that applies (number, PDF, stored) |
| GET | `/batches/:id/purchase-orders` | `purchase_orders.view` | The POs of a batch, newest first |
| GET | `/purchase-orders/:id` | `purchase_orders.view` | One PO with everything it prints |
| GET | `/purchase-orders/:id/download` | `purchase_orders.download` | The PO PDF exactly as it was generated |
| POST | `/purchase-orders/:id/cancel` | `purchase_orders.cancel` | Cancels a PO with a reason (kept with its number and PDF); a new PO can then be generated |

## Invoicing

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/invoicing/batches` | `invoices.view` | The invoicing grid: course, dates and milestones (from configuration) of each batch, with what each would be invoiced at, its invoice, and who last changed its student count |
| GET | `/batch-milestones/:id/details` | `invoices.view` | Milestone details: quantities, fee, amounts, invoice, payments, eligibility, approval and quantity history |
| PATCH | `/batch-milestones/:id/invoice-quantity` | `invoices.update_quantity` | Changes a milestone's invoice quantity with a reason (before its invoice is issued); amounts and GST are recalculated |
| GET | `/batch-milestones/:id/quantity-preview` | `invoices.update_quantity` or `invoices.generate` | What the milestone would be invoiced at on another quantity, or for another client: taxable amount, GST and total. Saves nothing |
| GET | `/batch-milestones/:id/quantity-history` | `invoices.view` | Every change of the invoice quantity of a milestone |
| GET | `/batch-milestones/:id/next-invoice` | `invoices.generate` | The number the next invoice of this milestone would get on a date (today without one), and the first and last date it may have. Counts and saves nothing |
| POST | `/batch-milestones/:id/invoices` | `invoices.generate` | Generates the milestone's tax invoice with the batch's Annexure service, after checking every condition again. The client billed, the student count and the references printed (Engagement Order, Batch-wise Order and its date) can be changed with it, and must be given when empty (OPEN_QUESTIONS Q-66). Its number and date can be given too; without them it gets the next number and today (Q-77) |
| GET | `/invoices` | `invoices.view` | Invoices (invoice history), newest first, with what was received and the totals of the filter |
| GET | `/invoices/:id` | `invoices.view` | One invoice with everything it prints |
| GET | `/invoices/:id/download` | `invoices.download` | The Tax Invoice: the PDF exactly as it was issued, or with format=docx a Word file made from the same stored values |
| GET | `/invoices/:id/logo` | `invoices.view` | The logo printed on an invoice, as it was when it was issued |
| POST | `/invoices/:id/cancel` | `invoices.cancel` | Cancels an invoice with a reason (kept with its number and PDF); the milestone can then be invoiced again (a replacement) |
| POST | `/invoices/:id/regenerate` | `invoices.cancel` | Issues an invoice again on the present terms of its batch (its fee was changed after it was issued), with a reason: it is cancelled and a new one with a new number replaces it, all or nothing, with the old and new amounts in the log. Refused while a payment is recorded on it, or when nothing changed (also needs invoices.generate) |
| GET | `/invoices/:id/history` | `invoices.view_history` | What happened to an invoice: issue, cancellation, payments, quantity changes |

## Payments

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/invoices/:id/payments` | `payments.view` | An invoice with what was received and outstanding, and every payment transaction on it in order |
| POST | `/invoices/:id/payments` | `payments.add` | Records a full or partial payment received against an issued invoice (not above the outstanding unless allowed in settings) |
| GET | `/payments` | `payments.view_history` | Payment transaction history, newest first, with the amount received in the filter |
| GET | `/payments/:id` | `payments.view` | One payment transaction |
| POST | `/payments/:id/reverse` | `payments.edit` | Reverses a payment with a reason (a new reversal transaction; the payment itself is kept unchanged) |
| POST | `/payments/:id/correct` | `payments.edit` | Edits a payment: reverses it and records the corrected payment in its place, with a reason, in one step |
| POST | `/payments/:id/documents` | `payments.add` | Adds a supporting document (PDF, PNG, JPG, XLSX, XLS, DOCX, DOC or CSV, at most 10 MB) to a payment |
| DELETE | `/payment-documents/:id` | `payments.edit` | Removes a supporting document from a payment (kept in the history) |
| GET | `/payment-documents/:id/download` | `payments.view` | Downloads a payment supporting document |

## Dashboards

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/dashboard/summary` | `management_dashboard.view_summary` | Summary cards (§13.2), for the filters |
| GET | `/dashboard/batches` | `management_dashboard.view_batches` | Batch-wise financial overview (§13.3) |
| GET | `/dashboard/batches/:id` | `management_dashboard.view_batches` | One batch: quantities, milestones and their configuration, amounts, received, outstanding; payment and quantity history when allowed |
| GET | `/dashboard/programs` | `management_dashboard.view_programs` | Program-wise overview (§13.4) |
| GET | `/dashboard/courses` | `management_dashboard.view_programs` | Course-wise overview (§13.5) |
| GET | `/dashboard/centres` | `management_dashboard.view_programs` | Centre-wise overview: courses, batches, students and amounts; batches without a centre together, last |
| GET | `/dashboard/quantities` | `management_dashboard.view_quantities` | Student quantity-wise overview (§13.6): original, approved and each configured milestone |
| GET | `/dashboard/milestones` | `management_dashboard.view_payments` | Milestone-wise payment overview (§13.7) |
| GET | `/dashboard/receivables` | `management_dashboard.view_receivables` | Upcoming receivables for the next 7 (§13.8) or 30 (§13.9) calendar days; each milestone counted once |
| GET | `/dashboard/outstanding` | `management_dashboard.view_outstanding` | Due for generation, payment pending, partially paid, overdue, fully paid and Not Eligible (§13.10) |
| GET | `/dashboard/charts` | `management_dashboard.view_summary` | The data of the dashboard charts (§13.12) |
| GET | `/invoicing/dashboard` | `invoicing_dashboard.view` | The invoicing dashboard: milestones by status, amounts, what is due for invoicing and what is coming up |

## Financial reports

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/reports` | `reports.view` | The financial reports, with what their date range applies to and their status filter |
| GET | `/reports/:key` | `reports.view` | A report for the filters: its rows, with its columns, totals (of every row, not only this page) and notes in meta |
| GET | `/reports/:key/export` | `reports.export` | The whole report for the filters as an Excel workbook or a PDF |

## Billing parties

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/company` | `settings.view` | The company: the seller on tax invoices (null until it is entered) |
| PUT | `/company` | `settings.configure` | Saves the company (invoices already issued keep what they printed) |
| POST | `/company/logo` | `settings.configure` | Sets the logo printed on new invoices (PNG or JPG, at most 2 MB) |
| DELETE | `/company/logo` | `settings.configure` | Removes the logo (from new invoices) |
| GET | `/company/logo` | `settings.view` | The logo of the company |
| GET | `/clients` | `settings.view` or `batches.view` or `invoices.generate` | Clients (Bill To), the default first |
| POST | `/clients` | `settings.configure` | Adds a client (the first one becomes the default) |
| GET | `/clients/:id` | `settings.view` or `batches.view` | One client |
| PUT | `/clients/:id` | `settings.configure` | Replaces a client (invoices already issued keep what they printed) |
| POST | `/clients/:id/make-default` | `settings.configure` | Makes a client the one billed when a batch names none |

## Third-party API

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/api-configs` | `api_config.view` | API configurations (credentials are never returned) |
| GET | `/api-configs/fields` | `api_config.view` | The SARTHI fields an API record can be mapped to |
| GET | `/api-configs/:id` | `api_config.view` | One API configuration |
| POST | `/api-configs` | `api_config.configure` | Creates an API configuration |
| PUT | `/api-configs/:id` | `api_config.configure` | Replaces an API configuration (credentials left out are kept) |
| DELETE | `/api-configs/:id` | `api_config.configure` | Removes an API configuration (its sync logs stay) |
| POST | `/api-configs/:id/test` | `api_config.configure` | Calls the API once: number of records, the field paths of one record and how the mapping reads it. Recognises the fields while there is no batch id. Saves no batch |
| POST | `/api-configs/:id/sync` | `api_config.sync` | Runs a synchronization now |
| GET | `/api-configs/:id/sync-logs` | `api_config.view` | Synchronization history of a configuration, newest first |
| GET | `/api-sync-logs` | `api_config.view` | The last calls of every API connection, newest first; changes=true: only those that changed something or failed |
| GET | `/api-sync-logs/:id` | `api_config.view` | One synchronization: counts, what it changed on each batch (at most 200) and the records skipped or with warnings |

## Settings

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/settings` | Any signed-in user | The settings (open-question defaults) |
| PATCH | `/settings` | `settings.configure` | Changes settings |

## Notifications

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/notifications` | Any signed-in user | The notifications the signed-in user may see, newest first |
| GET | `/notifications/unread` | Any signed-in user | How many notifications the signed-in user has not read |
| POST | `/notifications/read` | Any signed-in user | Marks notifications as read by the signed-in user: those given, or all |

## Lobby

| Method | Path | Permission | What it does |
|---|---|---|---|
| GET | `/lobby` | `batches.view` | The started batches: first those waiting for their configuration, with what each still needs, then those of the other system whose invoicing is already configured, with what it follows |
| GET | `/lobby/count` | `batches.view` | How many started batches wait for their configuration, and how many have it |
| POST | `/lobby/:id/configure` | `financial_config.configure` | Configures this started batch alone (OPEN_QUESTIONS Q-65): to its Annexure, the row of its table it follows (without one, the terms of the whole Annexure) and its fee (with the payment terms chosen, else those that usually apply). A fee other than that of its course under that Annexure is of this batch alone, and needs financial_config.activate; without a fee it takes the one of its course. It starts as soon as nothing else is missing. An approved batch that has not started gets only its row here |
