# Final assessments and certification

## Publish a first assessment

1. Sign in as an administrator. Open **Problem Management → Practice → Modules**, select the path language and choose **Create Module**.
2. Set **Module type** to **Final Assessment**. Enter a title, description, duration (1–480 minutes), pass threshold (1–100%) and attempts (0 means unlimited). Choose whether earlier modules are required. Enable automatic certificates if appropriate.
3. Choose question and option randomization. Optional tab-hide and full-screen exit counts are reported by browsers and never change marks or eligibility.
4. Search the existing MCQ, global problem and practice problem banks. Filter by bank, topic, language and difficulty. The MCQ schema supplies category, question text, options and answer. Category is its only topic/language metadata and there is no MCQ difficulty. Only published coding problems with hidden tests are eligible.
5. Select questions and assign 1–1,000 whole marks each. Use the arrows to set the sequence. A module can include up to 100 questions with up to 20 coding problems and a snapshot under 4 MB. Removing a selection leaves its bank record intact.
6. Save a draft, then drag the module into its intended position. Earlier modules are determined by the existing path order. Empty practice modules do not gate access. Edit the module, select **Published** and save. A published assessment needs at least one question. Module type stays fixed after creation.
7. Select the assessment in the same admin panel to review attempts, scores, completion totals and certificate actions. Unpublish by switching to Draft. Attempts already started keep their snapshots, and completed records remain available. Modules with attempt records and their containing paths cannot be deleted through the admin API.
8. With a student account, open **Practice → language** and choose **Start Assessment**. The confirmation starts a server timer. Use **Run Code** followed by **Submit Solution** for coding work. Confirm **Submit Assessment** after saving. Results link to the certificate, which also appears on **My Certificate**.

## Rules and storage

Each attempt is owned by the verified student. There is at most one active attempt per student across all paths. A repeated start for the same active module resumes it. A retry names the preceding attempt. Publishing a change affects future starts. A passing attempt permanently satisfies that module, even when an administrator revokes its certificate. Restoring the certificate reactivates its existing verification URL.

Premium coding problems retain their access requirements. MCQs earn the configured weight for the correct option. A coding problem earns its full weight only after an explicit submission of the same program and language that passed all hidden tests for the snapshot. Submission checks a server-side digest against the completed evaluation. There is no asynchronous grading queue. Drafts and unfinished runs earn zero. An accepted submission remains credited if the student subsequently edits their draft. Practice and leaderboard submissions are separate.

The backend compares integer marks before rounding the displayed percentage. A passed final counts once in path progress, alongside distinct published practice exercises, and earns one milestone. Repeated references never duplicate practice credit.

Draft changes use revision checks, per-save identifiers, retries and a tab-local session storage copy. The server applies only saves received before expiry. Unsynced work cannot be recovered from a closed tab or counted after the deadline. Save conflicts between tabs require reloading the server copy. The timer resynchronizes every 30 seconds and on visibility changes. Browser activity counts are optional, self-reported and unsuitable as evidence of misconduct.

An issued certificate is embedded in the same document as the result. The immutable award identity is the student plus final module, and the public verification ID is a random UUID. The verification page displays registered name at start, path, assessment, percentage, completion date and certificate ID to anyone with the link. There is no public certificate directory. A revoked certificate disappears from the student list and fails verification. Downloads are PNGs with the frontend verification URL. The existing Java milestone certificate stays separate. There is no QR dependency.

## Java milestone

The Java certificate requires 100 distinct problems solved in Java across global and practice coding banks. Each bank counts its own problem IDs once. Only account-linked, accepted, non-contest submissions with at least one test and all tests passed qualify. Quizzes and email-only submissions do not count.

The server checks after an accepted Java submission and when the student opens My Certificate. This also recognizes students who qualified earlier. The first issuance stores the registered name, the time of the 100th distinct solve and a public UUID in `javacertificates`. The account ID is the document key, so retries keep the same award. Startup initializes the unique UUID index. Existing submissions remain unchanged. Previously downloaded browser-only certificates cannot be verified through this system.

## Database and deployment

No production data migration or backfill is needed. Existing modules without moduleType are practice modules. No legacy submissions are linked or rewritten.

1. Follow [deployment configuration](DEPLOYMENT.md). Back up the target MongoDB database before rollout. Release backend and frontend together. Keep assessments in draft until all backend instances have the new handlers.
2. Start the existing Node backend with npm start. Its normal database connection creates indexes on the new assessmentattempts collection. The database user needs collection and index creation permissions. No new production secrets or environment variables are required.
3. Check assessmentattempts.getIndexes() in the target database. Expect unique indexes for user/module/attempt number, one active attempt per user, one passing attempt per user/module and sparse certificate ID, plus expiry and module report indexes. Existing indexes and records remain intact.
4. Keep at least one server.js process running. It scans expired attempts at startup and approximately every ten seconds. Requests also reconcile overdue attempts. Downtime can delay results, but cannot extend the deadline. The existing isolated Piston service must be configured for graded coding in Python, Java and C++. MCQ-only assessments do not need it.
5. Build CodingFrontend with npm run build. Serve its SPA routes including /assessment/:attemptId and /certificate/:certificateId and proxy /api to the updated backend. Use the canonical HTTPS frontend origin for downloads. Smoke-test a private path before general publication.
6. Before reverting the feature, close enrollment and let active attempts finalize. Keep the collection and index data for future reinstatement.

## API

All paths below start with /api. Use the existing session cookie, role and CSRF headers. Only single-certificate verification is public among the new endpoints.

| Method and path | Purpose |
| --- | --- |
| POST /languages/:languageId/modules | Admin creates a module with moduleType final_assessment and assessment rules |
| GET /languages/:languageId/modules, GET or PUT /modules/:moduleId | Admin reads or edits configuration, including ordered references |
| GET /practice/languages and /practice/languages/:slug/modules | Path listing, eligibility, remaining attempts, results and progress |
| GET /admin/assessments/bank | Admin selection metadata from three banks |
| GET /admin/assessments/:moduleId | Admin report rows |
| PUT /admin/assessments/:attemptId/certificate | Admin sets revoked true or false |
| POST /assessments/:moduleId/start | Start, resume or retry with previousId |
| GET /assessments/:attemptId | Read owned active snapshot or final result |
| GET /assessments/:attemptId/clock | Synchronize countdown or obtain final result |
| POST /assessments/:attemptId/save | Save revision, saveId, responses and optional integrity counts |
| POST /assessments/:attemptId/verify-solution | Verify index, language and code with the shared judge |
| POST /assessments/:attemptId/submit-solution | Record the verified solution for marks |
| POST /assessments/:attemptId/finish | Finalize once and return the stored result |
| GET /certificates | List current student's valid awards |
| GET /certificates/:certificateId | Verify a single award by UUID |

## Verification

Use a local mongod executable for integration testing. Set MONGOD_BINARY to the executable path for the backend suite. Without it, the isolated database test is skipped. Browser tests require Python Playwright and Chrome. They use temporary build output. The assessment browser suite uses an isolated loopback MongoDB, the real API and UI, and a simulated Piston response. It does not run submitted programs on the API host.

```powershell
Set-Location CodingBackend
$env:MONGOD_BINARY = (Get-Command mongod.exe).Source
npm.cmd test
Set-Location ../CodingFrontend
node --test test-calendar.js test-cases.js test-hints.js test-roadmap.js
python -X utf8 test-assessment-browser.py
python -X utf8 test-workspace-browser.py
python -X utf8 test-progress-sync.py
python -X utf8 test-browser-compiler.py
python -X utf8 test-calendar-browser.py
```

## Implementation files

- Backend additions include server/assessments.js, test/assessments.test.js and this guide.
- Backend updates include package.json, server.js, server/apiHandler.js, server/db.js, server/pageHandler.js, server/rateLimit.js, server/recommendations.js and server/workspace.js.
- Frontend additions under src/Components include Assessment.css, AssessmentCard.jsx, AssessmentCertificates.jsx, AssessmentPage.jsx, McqOptions.jsx, assessmentApi.js and assessmentSaver.js. Other additions include src/features/admin/problem-management/AssessmentFields.jsx and test-assessment-browser.py.
- Frontend updates include src/App.jsx, src/pageRoutes.js, src/roadmap.js, src/Components/CodeCompiler.jsx, src/Components/PracticeLearningPath.jsx, src/Components/Quiz.jsx, src/Components/UserDetail.jsx, src/features/admin/api/adminApi.js, src/features/admin/problem-management/ProblemManagementDashboard.jsx and test-roadmap.js.
