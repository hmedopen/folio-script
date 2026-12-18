# Folio Script — Master Performance & Settings Audit

**Audit date:** 18 December 2026  
**Scope:** Source-level investigation of the current working tree. No source, configuration, dependency, prompt, or schema changes.  
**Evidence labels:** **Confirmed** means visible in implementation; **Measured** means a runtime measurement was observed; **Architectural** means a design consequence inferred from code; **Unverified** means runtime behavior needs a representative workload.

## Executive findings

The current full-page scan is a serial, per-page pipeline. Scan Page and Scan All call the same operation, but each page completes local or cloud scanning, visual/context work, optional crop calls, translation, persistence, and chapter-intelligence updates before the next page starts. Precision mode already has a potentially independent local OCR stage, yet the queue waits for translation before starting OCR on the next page. That is the clearest structural opportunity.

There is no credible end-to-end timing baseline in this workspace. The repository benchmark assets are not present, its detector adapters synthesize predictions from annotations, and its app benchmark suite uses canned cases rather than the production OCR/Gemini path. Worker timings and some request durations are emitted in development diagnostics, but no captured workload report supplies median, tail latency, chapter throughput, memory, or UI commit data. A 90% chapter-time reduction therefore cannot be supported today.

Confirmed costs and constraints:

- Fast mode makes one full-page Gemini scan request and normally a second full-page image request for batch translation.
- Precision mode runs local OCR, one full-page Gemini context/classification request, up to three serial Gemini crop requests by default, then a second full-page image request for translation.
- The single scan queue runs one page at a time and waits until that page's work is complete. It then inserts a fixed page-boundary delay of 1 second for Flash profile entries or 30 seconds for Pro entries. These values come from static catalog estimates, not the user's live quota.
- Precision OCR uses ONNX Runtime Web through the production adapter, a dedicated worker, sequential tile detection, then sequential candidate recognition. It decodes the image once for dimensions and again in the worker. It does not use PaddleOCR in this production route despite the package name.
- Image blobs are stored unmodified in IndexedDB. Full-page image data is separately converted to Base64 for each visual Gemini request.
- Scan results are persisted across several separate IndexedDB transactions, then bubbles are written again by the queue. Manual-selection chapter translation also saves the full page bubble array once per returned bubble.
- The page thumbnail shelf fetches each page blob and creates an object URL for each mounted thumbnail. The component named VirtualizedDialogueList maps every bubble; it does not virtualize.
- Review Page and Review All share one evaluator. Review All processes at most two pages concurrently, then runs a chapter continuity pass.
- Manual selection Extract Page / Extract All is a separate offline OCR flow. Its OCR worker serializes jobs; Extract All processes pages sequentially. Manual translation is a distinct, sequential, text-only Gemini path.

The recommended target is a durable producer/consumer pipeline: one bounded local OCR worker produces a canonical, versioned OCR-ready result; a separate, project-aware Gemini scheduler consumes OCR-ready pages for visual verification and translation, while later pages continue OCR. Preserve Gemini visual context where it resolves ambiguity. Keep stage state, stable IDs, provenance, partial completion, cancellation, retries, and restart recovery explicit and idempotent. This should improve chapter throughput when local OCR and cloud work can overlap, but it does not establish a 90% reduction.

---

# Part I — Current system and performance audit

## 1. Architecture map

### 1.1 End-to-end dependency map

| Subsystem | Responsibility and inputs | Outputs and dependencies | Execution / synchronization | Latency contribution |
|---|---|---|---|---|
| Electron main and preload | Native file/model access, local model downloads and status, chapter acquisition, selected integration credentials | Narrow IPC bridge exposed through preload; handlers include local model and chapter-snatch operations | Renderer invokes IPC; Gemini calls do not go through this bridge | Model readiness and asset reads can affect cold-start OCR. No Gemini orchestration or chapter scan queue lives in main process. |
| App and Workbench | Folder/chapter/page metadata, active page, scan/review/manual-selection controls, page image and dialogue UI | Sends page targets to Zustand workbench store; receives scan and review status | React renderer; page switching changes active ID and loads selected page Blob and bubbles | Rendering, image hydration, state propagation, thumbnails, progress may affect responsiveness. No profiling data establishes their share of chapter time. |
| Workbench store | Operation settings snapshots, page bubbles, progress, page actions, review, translation, user edits | Calls scan queue, review engine, Gemini translation, IndexedDB and project-memory services | Zustand; settings are snapshotted at dispatch; page bubble state is also persisted | Per-page work is blocked until awaited stages complete. Full bubble arrays are copied into state on updates. |
| Main scan queue | Sorts Scan Page / Scan All targets, sets status, supplies previous-page context, retries selected failures, cancels active work | Calls scanPageWithGemini and persists returned bubbles | One global in-renderer queue, one active page; enqueue supersedes the earlier queue; chapter pages are sequential | Serializes OCR, context, translation, writes and pacing across pages. No durable queue or restart-resume state. |
| Scan orchestrator | Loads existing bubbles and context; calls hybrid scan; merges output; translates pending bubbles; writes scan, bubbles, domain state, scan run and intelligence | Canonical scan result, bubbles, status and partial warnings | Awaited stages within one page; manual edits in the pre-scan snapshot are preserved by merge | Cross-page dependency plus multiple serial request and write stages is on the critical path. |
| Precision local OCR | Language/model routing; model status/assets; image decode; tiles; detector; candidate OCR; line grouping and geometry | Local candidate regions, box geometry, confidence, diagnostics | Dedicated Worker and singleton engine; jobs serialized; detector tiles and text candidates iterated sequentially; WASM threading limited by runtime isolation | Cold model load, two decodes, tile/crop loops and main-thread handoff. Timings exist per worker job but are not a chapter baseline. |
| Gemini visual scan/context | Fast full-page scan, or Precision candidate review/classification/reading order and visual context; optional targeted crops | Structured scan results, region decisions, reading order, context and alternatives | Renderer fetch calls; requests are awaited; crop retry requests are serial | Full-page image payloads and provider latency dominate unknown portions of per-page time. |
| Translation | Builds prompt, includes source lines/context and (main scan path) full page image, parses JSON, maps IDs, humanizes Arabic | Raw/humanized translations and per-item outcomes | Main scan: one batch request after scan. Manual selection: one request per page, sequential page loop, no image | Model latency and a second page-image transfer. Some manual per-bubble persistence follows each response. |
| Review/QC | Snapshot, local structural checks, optional visual review, translation/language review, finding normalization, stale-snapshot guard, writes flags | Findings and updated review flags | Same evaluator for page and chapter; chapter has two-page concurrency pool and later continuity pass | Two potential Gemini calls per page, plus snapshot reads/writes and shared quota contention. |
| IndexedDB and localStorage | Original page blobs; bubbles, scans, page-domain state, run records, lore/intelligence, review and training data; app/project and settings state | Durable page/project state | DB schema v9; individual helpers generally open one transaction for one object-store key; renderer settings use localStorage | Scan awaits multiple writes; no atomic transaction spans all scan records. Whole folders array is rewritten on each folder-state change. |
| Diagnostics and benchmarks | Development diagnostic tap, local OCR stage timings, selected request timings, synthetic quality checks | Event/session reports or benchmark reports | Diagnostic tap is disabled in production; benchmark runners are isolated synthetic harnesses | Useful for diagnosis but cannot establish production chapter throughput or user-facing UI costs. |

### 1.2 Main execution paths

**Scan Page and Scan All**

Workbench constructs one target or all chapter targets and calls the same workbench-store action. scanSinglePage delegates to startBatchScan with one page. startBatchScan captures an immutable settings snapshot and sends the targets to the same ScanQueueManager. The queue sorts by page index and processes them sequentially. It obtains rolling context from the preceding completed page or IndexedDB, then calls scanPageWithGemini.

**Fast profile:** hybridScan immediately takes the direct Gemini scanMangaPage path. This is one full-page visual scan request. If un-translated source bubbles remain, geminiScan loads the page Blob again and batchTranslation sends the same full-page image with the OCR text and translation instructions. Thus the ordinary Fast path is two image-bearing requests per page, not a single end-to-end request. Fast disables targeted crop retries.

**Precision profile:** the local OCR worker detects/recognizes and creates candidate regions; Gemini receives the full page image plus candidate JSON to classify, interpret visual context, validate candidate readings, and determine reading order. If ambiguity remains, cropRetry makes up to three serial Gemini requests by default. Translation is then a further request with the full page image and source lines. The ordinary path is two full-page requests plus zero to three crop requests. Local-only partial results are retained when context or translation fails.

**Review Page and Review All**

Workbench passes one page or the chapter page list to auditChapterWithGemini. That wrapper selects scope and invokes runReviewEngine. Both scopes use evaluateSinglePagePipeline; chapter review uses a maximum of two page workers and adds chapter continuity evaluation after those workers finish. With an API key, a page may make one visual/scan call and one translation/linguistic call. With no key, the deterministic integrity stage runs and the result is partial.

**Manual selection Extract and Translate**

Manual selection creation stores geometry and stable bubble IDs. Extract Page / Extract All call manualOcrService and a separate worker that OCRs only marked regions. Extract All visits target pages sequentially and writes completed page state incrementally. Translate Page / Translate All call manualTranslationService. It creates one text-only Gemini batch for each page and iterates pages sequentially. For each returned bubble it updates the store and persists the whole page bubble array. This route is intentionally different from automatic page scanning: it preserves exact user-drawn geometry and does not scan unrelated regions.

**Translation of one ordinary bubble**

translateSingleBubble uses a single text-only Gemini request if source text exists. If source text is empty, it loads and Base64-encodes the full page image and asks Gemini to read and translate the selected box.

**Page navigation and image loading**

Workbench changes active page ID, loads that page's bubble array, and fetches its image Blob for the canvas. Each PageThumbnail independently fetches its Blob, creates an object URL, and revokes it on unmount. The thumbnail image element has lazy display loading, but Blob reads/object URL creation still occur for each mounted thumbnail. The page shelf itself is not virtualized in the inspected path.

### 1.3 Actual execution details and documentation discrepancies

- The production local OCR adapter in src/lib/localOcr/ocrRunner.ts creates ONNX Runtime Web sessions. It does not use PaddleOCR for the main automatic OCR route. Paddle-related code/package presence should not be mistaken for the active production adapter.
- The Scanning interface subtitle “German Hybrid” is a UI typo, and the registry still includes “Coming Soon”, balanced, and high_accuracy variants although the visible scan selector presents only Fast and Precision. balanced/high_accuracy map to Precision; coming_soon has no distinct scan strategy.
- The fallback remedy text refers to Settings > Local Models; the current settings navigation has no Local Models screen. Model management exists through the Electron model bridge.
- The settings registry describes a number of runtime bindings that have no runtime consumer in the inspected app.
- docs/TRAINING_STUDIO_AGENT_CONTRACT.md describes the developer-only Training Studio package and its annotation rules. It does not specify the production scan queue or establish OCR quality. README descriptions and benchmark report output are not equivalent to production measurement.

## 2. End-to-end performance findings

### 2.1 Confirmed bottlenecks and inefficiencies

| ID | Finding / evidence | Impact and certainty |
|---|---|---|
| P1 | Full-page processing is serial. src/lib/scanQueue.ts enqueue and processQueueSequentially sort and run one page at a time; startBatchScan does not overlap OCR for page N+1 with translation for page N. | Confirmed architectural limitation. Chapter throughput is the sum of page-stage times plus pacing; per-page latency is not improved by splitting queues, but chapter makespan can be. |
| P2 | A page contains multiple awaited Gemini operations. Fast calls full-page scan then image-bearing translation; Precision calls local OCR, image-bearing context, optional serial crop queries, then image-bearing translation. | Confirmed request count by source. Actual wall time, payload bytes and quota impact are unmeasured. Visual context in translation is deliberate and can resolve ambiguous source text/speaker tone; removing it without quality ablation is unsafe. |
| P3 | Page-level pacing is fixed by a static model RPM field and applied after the complete page operation. scanQueue.ts selects 30,000 ms for a profile at or below 2 RPM, otherwise 1,000 ms. A page can contain multiple model calls before this wait. | Confirmed fixed delay; correctness for the user's quota is unverified. It neither paces individual API calls nor coordinates other queues. The 30-second path inserts 30 seconds between every pair of pages, even when the actual current project quota differs. |
| P4 | There is no shared Gemini request scheduler. Scan, review, automatic translation, manual selection translation, crop retry and other direct fetch paths dispatch independently. | Confirmed lack of common scheduler in traced paths. These operations can contend against one project's shared limits even when they have separate UI actions. Google's current limits are model- and project/tier-dependent, evaluated across RPM, input TPM, RPD and other applicable limits, and not guaranteed at catalog estimates. See [official Gemini rate-limit documentation](https://ai.google.dev/gemini-api/docs/rate-limits). |
| P5 | Retry behavior is inconsistent by workflow. scanQueue retries selected 429/503/quota/rate-limit errors up to four times with exponential delay and jitter, then re-enters the whole page operation. Main batchTranslation returns a failed result for HTTP errors rather than retrying that request. Manual translation retries selected transient errors up to three times; review evaluators do not share that retry helper. | Confirmed. A scan retry can repeat preceding OCR/context work if a later thrown error escapes the scan operation. Some translation failures instead become partial results and do not trigger queue retry. Retry-After/structured retry timing is not used in the traced central queue. Official guidance recommends capped exponential backoff with jitter, retrying transient errors such as 429/408/5xx and not client errors such as 400/402/403. See [Gemini retry guidance](https://ai.google.dev/gemini-api/docs/troubleshooting). |
| P6 | The image is decoded more than once in Precision: extractImageDimensions decodes the Blob before the local worker, then the worker createImageBitmap-decodes it again. The page is also Base64-encoded separately for context and translation. Fast similarly reads dimensions and encodes the scan image, then separately re-reads/encodes it for translation. | Confirmed repeated preparation. CPU/memory/time cost is unmeasured; Base64 expands the in-memory representation by roughly one third before JSON/request overhead. A bounded shared page-preparation object can remove duplicate local reads/encoding, but repeated provider transfer remains unless the API supports a safe reusable file reference. |
| P7 | Precision context request serializes every local OCR candidate with the full image. Crop retry separately decodes/crops and sends up to three serial image calls. Retry code preserves existing OCR text and stores new candidate text as an alternative rather than automatically replacing the source. | Confirmed. Retry can consume provider time without correcting source text; its quality gain and cost have not been measured. Treat crop retry as ambiguity evidence for review, not as a guaranteed correction. |
| P8 | Automatic local OCR is sequential at multiple levels. ocrWorker awaits each tile detector call, then each candidate recognition call. The engine queue serializes worker jobs. WASM threads are limited unless cross-origin isolation and SharedArrayBuffer allow more threads; inspected route is CPU/WASM, not a GPU path. | Confirmed execution model. It may be a major local bottleneck, especially on long vertical pages with more tiles, but there is no hardware-correlated timing evidence. Parallelizing arbitrary crops risks memory pressure and OCR quality changes. |
| P9 | Page results are persisted in multiple separate awaited transactions: page scan, page bubbles, domain state and scan-run record. The queue then saves the same returned bubble array again after scanPageWithGemini has persisted it. | Confirmed duplicate/serial writes. No storage profiling proves the share of latency. Independent stores do not commit atomically, so interruption can leave a mixed representation. |
| P10 | Manual Translate All calls onRegionResult once per bubble and setPageBubblesDirect persists the whole page array each time. | Confirmed write amplification. For B translated bubbles on one page this performs B full-array writes and B transactions, though the model returns a page batch. It protects incremental visibility but can be replaced by an in-memory incremental view plus one atomic page checkpoint without losing partial results if the outcome set is saved together. |
| P11 | Model status/manifest is queried as part of local OCR readiness/execution. Model sessions and asset revisions are cached, avoiding repeated model initialization on a warm worker; but status/route checks and page decode remain in each page flow. | Confirmed cache structure; overhead unmeasured. Preserve warm session reuse. Measure cold and warm paths separately. |
| P12 | The image import path persists each original File and extracts dimensions page-by-page; it does not resize or recompress on ingestion. | Confirmed. This preserves source quality, but very large images may increase decode memory and transfer time. Do not downscale source data without a quality comparison; use temporary derived representations if supported. |
| P13 | Page thumbnails independently fetch stored original blobs and create URLs. The dialogue list maps every bubble despite its “Virtualized” name. | Confirmed potential UI cost/memory pressure for large chapters/pages. No React render profile or scroll-jank measurements were captured, so this is an unmeasured UI risk rather than a proven chapter-time bottleneck. |
| P14 | App.tsx serializes the entire folders/chapter/page metadata tree to localStorage whenever folders state changes. | Confirmed write shape. It is not in the normal per-page OCR critical path, but adds synchronous main-thread work for metadata-heavy edits/imports. |
| P15 | Context and prompt construction occur once per page operation, with project lore/chapter intelligence retrieval and previous-page rolling context. The registered memory token cap is not applied by the traced translation/prompt path; manual translation has its own fixed character-budget context builder. | Confirmed duplicate policy and unconnected setting. Prompt cost is provider-side and may be material; local prompt assembly time has not been measured. |
| P16 | Scanning profile and fallback semantics are inconsistent. Fast explicitly enters direct Gemini and disables crop retry. Precision does local OCR plus Gemini context but blocks the full Gemini scan fallback on local model/route failure; the fallback toggle disables the Precision context pass when off rather than enabling an alternate full-page recovery. | Confirmed behavior. This creates a misleading control and can reduce recovery. Fast already uses Gemini; keep reliable fallback as automatic internal policy, not a second user-facing mode toggle. |
| P17 | Main scanning does not show the stale-snapshot check used by review. geminiScan loads existing bubbles before long async work and merges with that snapshot later. The merge protects edits present in the loaded snapshot, but the inspected path does not perform reviewSnapshot-style version verification before persisting. | Confirmed missing equivalent guard; race outcome is unmeasured. Editing source/geometry while scanning or a retried operation is in-flight needs targeted race validation before introducing concurrency. |
| P18 | A scan queue operation and manual OCR/translation queue state are in-memory. ScanRunRecord records per-page status, but the queue is not durable and no startup resume/reconciliation path was found. | Confirmed absence in inspected paths. Process restart loses queued work; a record left running must be interpreted as abandoned. Partial completed page output is persisted, but automatic resume is not provided. |

### 2.2 What genuinely depends on earlier pages

- Local page detection/OCR, region geometry, and page-local candidate validation do not inherently need a previous page result. They are producers that can run while network work for another page is in flight.
- Reading order and grouping are page-local after regions are known. The Precision Gemini context pass reads page artwork and all candidate regions; it can run as soon as that page's OCR result is stable.
- Translation needs stable source lines, bubble IDs, geometry, type/typer, and reading order for that page. Those are page-local.
- Project lore and chapter intelligence are retrieved at page-operation time, and rolling context is built from the preceding page. This is a real context dependency for cloud interpretation/translation, not a dependency of local OCR. Context can be captured as a versioned snapshot at translation dispatch, using the most recent completed page/lore revision.
- Manual translation's chapter snippet can include OCR/translations from other pages, and its rolling context reads the previous page. That behavior needs an explicit snapshot rule when pages become concurrently ready.
- Review's chapter continuity check genuinely depends on multiple page outputs and runs after page workers complete. It need not block OCR/translation production.

## 3. Real performance baseline and measurement plan

### 3.1 Current baseline

| Metric requested | Evidence available in this checkout | Current result |
|---|---|---|
| Per-page local OCR total and cold/warm split | Worker exposes init, decode, detector, OCR, postprocess, total, tile/crop counts and memory estimate. No representative captured run is present. | Not measured |
| Detection versus crop recognition | Separate detectorMs and ocrMs instrumentation exists; per-tile/candidate granularity is not a saved chapter report. | Not measured |
| Gemini context/full scan/crop/translation latency | Some direct request duration diagnostics exist. No session data or request-count report for a real chapter is present. | Not measured |
| Image read, dimension decode, Base64 preparation, payload byte count | No complete timing/byte trace across both requests was found. | Not measured |
| Queue wait and cooldown | Queue status is observable and fixed delays are evident in source. No recorded wait histogram exists. | Not measured; policy cost can be calculated from static code |
| Persistence and serialization | IndexedDB helpers use separate transactions; no transaction-duration or serialized-byte metric was found. | Not measured |
| UI commit/render latency | No React commit profiler or page-render instrumentation was found. | Not measured |
| Chapter total, pages/minute, P50/P90/P95, failure/retry rate | No real app workload report. | Not measured |
| Peak memory, CPU/GPU | Worker emits an estimate; no host-level page/chapter report. No GPU path was found in OCR route. | Not measured |
| OCR/box/order/translation quality on real source pages | No usable benchmark image corpus was found. The benchmark README lists image paths, but image/annotation files are absent; detector adapters synthesize outputs from ground-truth annotations/tags and simulated latency. The app benchmark uses canned synthetic cases and ignores the settings snapshot in case execution. | Not a production quality or speed baseline |

Accordingly, the only defensible baseline is **not established**. Do not quote the checked-in synthetic detector report's latency as production OCR performance. The requested 90% reduction is an aspiration, not a measured forecast.

### 3.2 Reproducible measurement plan

1. Create a rights-cleared, immutable test set stratified by short manga pages, dense pages, long vertical pages, high bubble counts, and difficult/ambiguous source text. Store gold OCR text, region boxes/polygons, physical-bubble/grouping labels, reading order, and review labels. Evaluate translation separately with human scoring; CER is not proof of good Arabic localization.
2. Run the same workstation, build, model revisions, API project/tier, and network conditions for all comparisons. Record cold first-page startup separately from warm worker/session throughput. Record source dimensions, bytes, language route, tile count, candidate count, and bubble count.
3. Stamp every page operation and stage attempt with a shared correlation ID and monotonic timings: enqueue/wait, model readiness, asset read, dimension decode, worker transfer, worker decode, tile detector, crop recognition, grouping, context prompt assembly, request dispatch/completion, crop retries, translation prompt build/dispatch/parse/humanizer, each IndexedDB operation, and UI commit. Track exact request count and input/output bytes/tokens where available. Never record API keys or source dialogue in telemetry.
4. Compare cold and warm page latency, P50/P90/P95, total chapter makespan, OCR-ready and translation-ready throughput, requests per page, retry rate, partial/failure rate, and process/worker memory. Capture CPU utilization and device details. Attribute queue wait and server request time separately.
5. For each optimization, use the same pages/config/model and compare both speed and quality: OCR CER/WER; detection precision/recall and IoU; grouping and order accuracy; unchanged human edits/IDs; translation completeness/meaning/tone; review precision; cancellation and partial recovery; restart behavior.
6. Benchmark page-only and chapter workflows separately. Include a quota-observation window with scan, manual translation, and review activity to prove shared scheduling respects current model/project limits.
7. Publish raw anonymized stage events and a summary report; do not overwrite a checked-in quality baseline from synthetic cases. Promotion requires human-reviewed quality evidence.

### 3.3 What is the theoretical speed ceiling?

Let O be local OCR time per page, R be awaited cloud work per page (visual/context plus translation and any required inter-request pacing), and W be required persistence. The current chapter schedule is approximately:

- Fast: N × (full-page scan + translation + persistence + page pacing).
- Precision: N × (local OCR + visual/context + crop retry calls + translation + persistence + page pacing).

With one OCR worker and one effectively serial, rate-limited Gemini lane, decoupling permits OCR for the next page to overlap the prior page's cloud stages. A simplified high-N makespan is approximately N × R + N × W + O for startup fill, instead of N × (O + R + W). If O and R are similar, this overlap alone tends toward at most about 2x throughput; if cloud work dominates, the gain is smaller. A project with more valid provider capacity could permit additional bounded network concurrency, but that must be measured against real RPM/TPM/RPD and quality.

A 90% time reduction means roughly 10x speedup. It cannot be inferred from pipeline overlap alone. It would require evidence that most elapsed time is avoidable fixed waiting/repeated work or that safe, quota-compliant concurrency reduces the critical path by an order of magnitude. Current measurements do not exist, and the provider/hardware lower bound is unknown.

## 4. Architectural alternatives

| Option | Expected performance | Complexity / resources | Quality, failure and recovery implications | Decision |
|---|---|---|---|---|
| A. Keep current page-at-a-time pipeline, tune waits | Removes only waits shown to be unnecessary; may be material if 30-second path is over-conservative. | Low. Requires shared quota telemetry and stage-specific retry. | Preserves existing order and context semantics; does not overlap local OCR with Gemini. Must not relax pacing without quota evidence. | Short-term containment only. |
| B. Parallelize complete page operations | Could shorten makespan when API and local resources tolerate simultaneous pages. | Medium implementation, high memory/model contention, multiple inflight images. | Loses previous-page causality or requires speculative context; creates more 429s and stale writes; CPU/WASM may compete. Cancellation and retries become harder. | Not recommended as first design. |
| C. Independent OCR and translation queues | Allows OCR page N+1 while Gemini works on page N; incremental page results. | Medium-high; needs explicit page-stage state, durable queue, central API scheduler, output versions. Keep OCR lane bounded to one worker initially. | Good fit for actual dependency graph. Must freeze OCR-ready data and use context/source versions so edits or newer chapter intelligence cannot accept stale translations. | Strong direction. |
| D. Full producer-consumer stages with shared context snapshots | Same overlap, plus clear OCR-ready, visual-verification, translation and review stages. Adaptive remote lane; page context snapshot at dispatch. | High; durable state machine, idempotency, backpressure, migration and stage observability. | Best explicit handling of partials, retries, cancellation and restart. Requires reconciliation with existing scan/domain state and stable BubbleItem IDs. | Recommended target. |
| E. Combine scan and translation in one model request | Could remove one full-page request/round trip if output contract is redesigned. | Medium prompt/API-contract change. | Unverified quality risk: scan needs normalized geometry/order and literal source text; translation needs grounded source and output ID completeness. One response can fail both stages and make retries more expensive. | Controlled future experiment only, after baseline. |
| F. Remove image from translation request | Saves repeated image encoding/transfer if image is not needed. | Low code complexity, high quality validation need. | Current prompt asks image to resolve ambiguous OCR and understand speaker relationships. Must compare ambiguous/dense cases and human review before adoption. | Do not do without blinded quality ablation. |

## 5. Recommended target architecture

### 5.1 Work and data contracts

Introduce durable page work records and make each stage a separately committed transition. IndexedDB contains page blobs, bubbles, scans, page-domain state and scan-run records, but the scan run currently records a running/terminal outcome rather than a resumable stage queue.

- **Page source version:** identify the exact input image and metadata revision. Reordering pages changes chapter context ordering but not image identity.
- **OCR stage:** queued → running → ready, partial, failed or cancelled. Its artifact contains stable region/bubble IDs, normalized geometry and coordinate transforms, source text, confidence/flags, reading order, source-language route, model revisions and provenance. Persist it before translation can start.
- **Visual interpretation stage:** optional for Fast; required by Precision to retain page-artwork understanding/classification/order where the design requires Gemini. Consume one immutable OCR artifact and preserve independent failure status. A context failure must leave OCR usable.
- **Translation stage:** blocked until its OCR artifact is stable; capture a versioned snapshot of source lines, page order, previous-page context, project lore, chapter intelligence, prompts and model. Persist raw and humanized translation mapped by stable IDs.
- **Review stage:** separate, snapshot-based job. Keep Review Page / Review All on the same evaluator. Chapter continuity may follow completed page audits and must report partial status if some pages fail.

Each stage key should be idempotent: page ID + source revision + stage version + relevant settings/context fingerprint. A repeated delivery must not duplicate a bubble, translation-history entry, or review finding. Store result provenance and attempt IDs. Use at-least-once recovery with idempotent commits; do not rely on exactly-once event delivery.

### 5.2 Scheduling and context

- Start with one warm local OCR worker and bounded memory, not unbounded parallel pages. Process tiles/candidates serially until profiling shows a safe batched implementation; use device capability only after memory and accuracy checks.
- Let local OCR run for the next ready page while the API scheduler performs visual/context/translation work for the current page.
- Put all Gemini paths behind one renderer service scheduler: scan, Precision context, crop retry, main batch translation, manual translation, bubble translation and review. Key budgets by provider project/model rather than API key. Track RPM and input TPM where available, daily request counters, in-flight work, server retry metadata/Retry-After and transient overload responses. Keep bounded concurrency and apply exponential backoff with jitter only to transient failures.
- Preserve context causality without making OCR wait. At cloud dispatch, snapshot preceding completed source/translation and the latest approved lore/intelligence revision. If a prior page is unfinished, use the last available context and mark that provenance; do not block page-local OCR. Avoid speculative overwrite if context later changes.
- The page translation must remain grounded in supplied OCR and stable IDs. Keep the original page image available for Gemini where visual disambiguation improves quality. Cache prepared bytes per active job with a bounded lifetime; do not retain Base64 for every chapter page.
- If OCR is incomplete, translate only stable, non-empty eligible regions or allow a user to dispatch after review. Preserve partial translations and identify omitted IDs; never silently treat an incomplete response as complete.

### 5.3 Integrity, cancellation and recovery

- Capture source and bubble version hashes. Before committing, verify the target source/geometry/text has not changed. If it has, keep the user's edit and mark affected translations stale rather than overwriting them.
- Manual source-text or geometry correction invalidates translation for affected IDs. Updates to previous-page/chapter context can mark dependent downstream work context-stale, but should not silently erase existing translations; retranslation should be explicit or follow a defined policy.
- Give OCR and translation separate cancellation controls and stage-specific AbortSignals. Cancelling translation must not discard successful OCR. Cancelling OCR prevents new dependent translation jobs but preserves completed artifacts.
- Persist stage transitions and attempts. On restart, reconcile persisted running attempts to interrupted, verify source/config fingerprints, then resume only safe queued/failed stages. Keep a visible “needs retry” state for errors that require a model, key or user correction.
- Keep page status truthful: OCR incomplete, interpretation incomplete, translation incomplete and review incomplete are separate conditions. Existing partial-result behavior is a useful contract to preserve.

## 6. Prioritized optimization roadmap

Expected benefit is qualitative because no timing baseline exists. Category A/B/C follows the audit brief.

| Priority | Category | Proposal and evidence | Expected benefit / confidence | Risks and dependencies | Verification gate |
|---|---|---|---|---|---|
| 0 | A | Build a real rights-cleared performance/accuracy corpus and stage timing report. Current benchmark assets are missing/synthetic; worker alone has some timings. | No direct speed gain; essential to rank later work. High confidence in need. | Ground-truth curation cost; keep private/user content out of telemetry. | Reproducible cold/warm baseline with stage breakdown, chapter percentiles, quality, memory and retry counts. |
| 1 | A/B | Replace fixed page-boundary pacing and inconsistent retries with a central, project/model-aware scheduler and per-request retry metadata. | May remove unnecessary waits and reduce 429/duplicate work; magnitude unknown. High confidence coordination is absent. | Live provider limits vary; preserve throttling under concurrency. | Replay recorded 429/503 scenarios; prove no increase in rate failures, retries or incomplete outputs at matched workload. |
| 2 | A | Prepare one bounded page object and reuse its Blob/dimensions/decoded representation/encoded data within that page job; remove the second dimension decode where worker can return dimensions. | Reduces repeated local I/O, decode and encoding; likely secondary to remote latency, unmeasured. Medium confidence. | Cached decoded canvases and Base64 increase memory; keep per-page LRU/lifetime. | Measure prep CPU, allocation/peak memory and request bytes on long pages; compare OCR output equivalently. |
| 3 | A | Remove duplicate bubble persistence and batch manual translation's per-bubble full-array writes into page-level checkpoints. | Reduces serialization and IDB transaction count; impact depends on bubble count and storage latency. High confidence of fewer writes. | Do not lose partial returned results; page checkpoint must preserve raw/humanized history and manual edits. | Fault-inject before/after commit, compare IDB writes, recover same IDs and translations. |
| 4 | B | Separate OCR-ready production from Gemini consumption using a durable producer/consumer coordinator; begin with one OCR worker and quota-limited network lane. | Strongest throughput opportunity because current page stages cannot overlap. Gain is bounded by slower lane; no percentage forecast. High architectural confidence. | High complexity; ordering/context, stale edits, restarts, cancellation and partial status. | A/B chapter makespan and page-ready times with matched quality; interruption/restart and edit-race gates. |
| 5 | B | Share page/stage scheduling across automatic scan, manual translation and Review, while retaining workflow-specific payloads. | Avoids independent quota bursts; better progress and retry consistency. Throughput impact depends on quota contention. | Review may need priority; manual crop OCR cannot be conflated with full-page OCR. | Mixed-workload quota test with review/scan/manual actions concurrently. |
| 6 | A/B | Virtualize page thumbnails and actualize dialogue-list virtualization; add React commit and Blob-read timing. | Likely improves large-chapter navigation and memory, not model throughput. Medium confidence in scalability improvement, low confidence in current impact. | Stable selection, drag/reorder, keyboard navigation and scroll anchoring. | Large project with thousands of bubbles/pages; compare mount count, memory, commit time and interactions. |
| 7 | B | Optimize ONNX OCR only after worker profiling: model warm-up, batch detector tiles/crops where supported, reuse tensor buffers, evaluate safe concurrency/threads. | Potentially meaningful for CPU-heavy long pages. Low forecast confidence before data. | WASM memory exhaustion, hardware variability, coordinate ordering, missed boxes/CER regressions. | Per-language long-page corpus, cold/warm and memory checks; no release without quality non-inferiority. |
| 8 | C | Ablate full-image context and optional scan/translation request consolidation only after baseline. | One less round trip could matter if quality remains stable. Unknown. | OCR, visual classification and translation contracts may fail together; context loss can hurt ambiguity/speaker decisions. | Blinded human review across ambiguous/dense cases plus latency comparison. |
| 9 | B | Add durable stage recovery/version checks before increasing concurrency. | Improves reliability and avoids lost work, rather than reducing normal-path latency directly. | Requires additive persistence compatibility. | Restart at every stage boundary; confirm no stale writes, duplicate IDs/history or dropped manual edits. |

---

# Part II — Complete settings audit

## 7. Inventory method and storage locations

The typed registry in src/services/settings/settingsRegistry.ts contains **48 settings**, not 45. They persist in localStorage under dragonfly44_settings_v6, with a last-known-good copy and legacy individual-key migration. Effective values support global, project and chapter scope. SettingsModal offers staged drafts, but its Apply loop calls setSettingValue one item at a time and does not check the returned success result before marking the draft snapshot applied. It also chooses project scope for project-capable fields and otherwise writes global; it does not expose chapter scope.

PromptsView is a second source: folio_saved_prompts_v2 persists immediately on each edit/toggle, while also changing staged master-prompt values. Discarding Settings can therefore leave prompt edits stored in one place while settings fields were discarded. Custom typers live in dragonfly44_typer_settings and are staged by SettingsModal. Folder/chapter/page metadata is stored separately in dragonfly44_folders_v5; it is project data, not a preference.

Other settings/policy stores found:

- ProjectMemorySettings is a separate IndexedDB-backed project-memory object with eight fields. Registry memory settings are not wired into it. The actual type's approval/merge enum definitions differ from the registry.
- Benchmark baselines and active baseline selection are stored by BaselineStore in localStorage. quality.active_baseline_id is separate and unused by that store.
- Floating utility-panel geometry and diagnostic-session/tool state are persisted outside the registry; they are window/session state, not pipeline tuning controls.
- Google Drive client ID/API key registry entries are not read by the Drive bridge in the traced renderer. The Electron bridge exposes its own get/set credentials API.
- GEMINI_MODEL_PROFILES is a non-registry engine catalog with hand-maintained model IDs and estimated RPM/TPM/RPD values. It directly drives the fixed queue cooldown but does not represent a user's live provider limits.
- Old individual dragonfly44_* localStorage keys are retained as migration aliases by SettingsService.

## 8. Complete registry table: all 48 typed settings

Classification is exactly one primary recommendation per registry entry. “Remove” means remove that setting/control from the user settings model; it does not mean deleting user data without a migration. See final proposal and migration section for target behavior.

| Current setting and default | Actual current behavior | Decision | Proposed destination |
|---|---|---|---|
| general.gemini_api_key — empty | Used in Gemini scan, translation, review and connection test. Persisted in renderer localStorage; API requests include the key in the query string. | MODIFY | “Gemini API key”, empty until configured, account/global. Use protected desktop credential storage and avoid ordinary settings persistence/logs. |
| general.google_drive_client_id — empty | Registry declaration only in traced settings consumer search. Electron chapter-snatch/Drive IPC has its own credential bridge. | REMOVE | Remove duplicate dead registry field; continue using actual Drive credential flow. |
| general.google_drive_api_key — empty | Registry declaration only in traced settings consumer search; actual Drive key is handled separately through Electron bridge. | REMOVE | Same as above. |
| translation.model — gemini-3.8-flash | Model is resolved and used by scan, translation and review. Static profile catalog includes IDs/quota assumptions. | MODIFY | “AI model”. Default to a current recommended supported model; dynamic/validated catalog with speed/cost/quality labels and advanced custom option. |
| translation.custom_model — empty | Used only when model is custom; empty custom value falls back silently to gemini-3.8-flash. | MODIFY | Advanced “Custom model ID”, blank, strict model-ID validation and visible error instead of silent substitution. |
| translation.eloquence — 2 | Compiled into translation instructions and local Arabic humanizer; values 1–3. | KEEP | “Arabic style”: 1 Casual, 2 Standard, 3 Formal/Dramatic; default 2; translation subsystem. |
| translation.fidelity — localized | Used by translation instruction compiler. faithful/localized/expressive. | KEEP | “Translation style”: Faithful / Natural / Expressive; default Natural; translation subsystem. |
| translation.humanizer_enabled — true | Controls local Arabic humanizer; separate from intensity. | MERGE | Merge with humanizer_intensity into one “Arabic naturalization” control: Off, Light, Standard, Strong; default Standard. |
| translation.humanizer_intensity — balanced | Controls local humanizer intensity; no useful independent need for a second enabled toggle. | MERGE | Same merged naturalization control above. |
| translation.orthography_mode — correct_spelling | Controls correct-spelling vs relaxed Arabic orthography in instruction/humanizer path. | KEEP | “Arabic spelling”: Correct (default) / Relaxed; translation subsystem. |
| translation.master_prompt_override — empty | Injected as high-priority directive when active. PromptsView compiles enabled saved prompts into it. | MERGE | Merge with saved prompt library into “Translation instructions”; project-scoped directives, default empty/inactive, explicit active selection. |
| translation.master_prompt_active — true | Enables/disables override. Prompt collection separately computes active state and writes it into draft values. | MERGE | Same single prompt-library state; no duplicate arm switch alongside prompt enabled state. |
| scanning.profile — fast | fast routes to full-page Gemini, precision routes through local OCR + Gemini context; registry also accepts coming_soon, balanced, high_accuracy. | MODIFY | “Scan quality”: Fast Cloud / Precision Local OCR + Visual Context. Default Fast Cloud; two functional values only. |
| scanning.reading_convention — auto | Routes geometric reading order; auto selects vertical webtoon only when aspect ratio exceeds 2, otherwise manga RTL. Gemini visual order can supersede geometric fallback. It also acts as language-routing prior for fresh local OCR. | MODIFY | “Reading order”: Auto / Manga RTL / Vertical Webtoon / Left-to-right. Default Auto. Clarify heuristic/visual fallback and decouple from language inference. |
| scanning.include_sfx — true | Changes scan/context prompts and result filtering/reconciliation; no separate SFX model call. | KEEP | “Include sound effects”, on by default; scanner and workspace filtering. |
| scanning.allow_gemini_fallback — true | UI says fallback if local OCR fails. Fast is already Gemini. Precision does not full-fallback; false skips context pass. | REPLACE | Remove user toggle. Implement automatic internal recovery per stage; Precision preserves local OCR partials and uses validated fallback only when it improves recovery. |
| scanning.ocr_confidence_threshold — 0.70 | Used in hybrid verification and residual retry selection. UI fallback shows 0.65, range 0.20–0.95; registry default 0.70. Crop helper also has hard-coded <0.65 selector and other flags. | REPLACE | Replace exposed scalar with calibrated internal uncertainty/verification policy. Do not expose uncalibrated scores as an acceptance promise. |
| scanning.enable_crop_retries — true | Enables Gemini crop requests on residual flags; does not rerun local OCR at native resolution as UI description implies. | MERGE | Merge into automatic internal ambiguity policy. Do not expose a per-user retry switch. |
| scanning.max_crop_retries — 3 | Consumed by scan store but not shown in Scanning UI; registry accepts 1–5 while validator accepts 1–10. | REMOVE | Remove as user setting; internal scheduler selects bounded crop budget from quota and evidence. |
| scanning.source_language — auto | Controls language routing. On a fresh page with no script sample and Auto, local route may default to Japanese/multiscript. | MODIFY | “Source language”: Auto / English / Japanese / Chinese / Korean. Default Auto with script detection before OCR; request explicit choice when genuinely ambiguous. |
| review.profile — balanced | Settings UI offers profiles, but runChapterReview does not pass it; review engine defaults to balanced. It has no runtime effect. | REPAIR | “Review depth”: Quick / Standard / Thorough, default Standard; each value maps to explicit evaluator stages and thresholds. |
| review.auto_correction_eligibility — false | UI and SettingsService safety override exist; no automated correction-batching runtime consumer was found. | REMOVE | Remove until an implemented, auditable correction feature exists. Keep review findings and human acceptance workflows. |
| review.ambiguous_ocr_abstention — true | UI exists, but review evaluators do not consume it in the traced path. | REPAIR | Make ambiguity abstention a non-overridable internal safety rule; do not offer a switch that can weaken review silently. |
| review.severity_threshold — moderate | Registry/preset value; no workspace finding-filter consumer was found, and inspected Review view does not expose it. | REMOVE | If filtering is needed, make it a view-only display filter that never alters QC findings. |
| memory.learning_mode — candidate_only | Settings UI writes registry state; project-memory service has a distinct project-level settings object and no bridge from this key. | REPAIR | Wire one project-scoped “Knowledge learning” mode to authoritative memory service. Default to review suggestions; define Off / Suggestions / Auto after behavior is verified. |
| memory.approval_strictness — model_inferred_and_conflicts | No registry consumer found. Registry allows all_ai, while ProjectMemorySettings type uses all_proposals. | REPAIR | Define one supported approval rule in project-memory source of truth; keep internal or advanced, default human approval for model-inferred/conflicted candidates. |
| memory.cross_chapter_learning — true | Registry UI only; separate project memory data store exists, but this key is not passed to it. | REPAIR | Wire project scope to actual propagation behavior or remove if project scope always defines propagation. |
| memory.context_budget_tokens — 2000 | UI slider max 6000 while registry allows 8000 and validation accepts 200–16000; translation compiler path does not read this key. | REMOVE | Make prompt context budget an internal token-aware policy until a real user need and enforcement path exists. |
| memory.auto_merge_policy — conservative | No runtime consumer from registry. ProjectMemorySettings allows strict/conservative but not permissive, while registry/presets include permissive. | REPAIR | One authoritative internal merge-safety policy; remove unsupported permissive mode. |
| workspace.default_zoom — 100 | Registry only in traced consumers; no settings UI consumer or canvas zoom initialization reads this ID. | REMOVE | Remove dead setting. Keep explicit zoom controls and reset behavior. |
| workspace.reading_direction — rtl | Registry declaration only in traced consumers. Scan reading order and raw export text direction are separate controls. | REMOVE | Remove duplicate/inert setting; retain reading-convention and export text-direction preferences. |
| workspace.overlay_boxes_visible — true | Read by CanvasPane and controls dialogue box overlay. | KEEP | “Dialogue boxes”, on by default; workspace display. |
| workspace.overlay_reading_order_visible — false | Internal registry field; no render consumer was found. | REMOVE | Remove until a supported flow-arrow overlay exists. |
| workspace.overlay_panels_visible — false | Read by CanvasPane; controls panel polygon rendering. | KEEP | “Panel boundaries”, off by default; workspace display. |
| workspace.overlay_review_markers_visible — true | Read by CanvasPane and controls review flags on artwork. | KEEP | “Review markers”, on by default; workspace display. |
| workspace.coordinate_diagnostics — false | Read by CanvasPane; dev HUD. Description mentions timings but there is no complete renderer profiler. | KEEP | Keep under Developer Diagnostics only, default off; not a normal workflow setting. |
| workspace.selection_overlay_size — medium | Read by CanvasPane; controls outline/handle display only. | KEEP | “Selection outline size”: Small / Medium / Large, default Medium. |
| workspace.badge_size — small | Read by CanvasPane; controls badge dimensions. | KEEP | “Dialogue badge size”: Small / Medium / Large, default Small. |
| workspace.double_click_confirmation — true | Read by confirmation hook; controls double confirmation for destructive/reorder actions. | KEEP | “Confirm destructive actions”, on by default; workspace safety preference. |
| general.keep_utility_rail_expanded — false | Read by Workbench and updated through settings event path. | KEEP | “Keep tools expanded”, off by default; workspace preference. |
| quality.benchmark_mode — smoke | Benchmark screen accepts an explicit mode argument; registry value is not read by runner. | REMOVE | Keep suite mode as a benchmark-screen run choice, not a general preference. |
| quality.regression_gate_enabled — true | Settings UI toggle exists; benchmark runner computes hard gates independent of this value. | REMOVE | Critical safety/integrity gates must not be user-disableable. |
| quality.max_allowed_cer — 0.05 | UI slider and registry value; production/synthetic runner does not compare CER to this setting. | REMOVE | Put validated CER thresholds in a locked benchmark baseline, not end-user settings. |
| quality.min_detection_recall — 0.90 | Registry value; no runner consumer found. | REMOVE | Same locked benchmark configuration; not a runtime scan setting. |
| quality.active_baseline_id — dragonfly44_baseline_v1 | Registry value is not used; BaselineStore has a separate localStorage active baseline key and store method. | REMOVE | Keep active benchmark baseline in benchmark-tool internal state only. |
| manual_selection.last_typer_id — speech_bubbles | Read/written by workbench store to remember manual typer choice. | KEEP | Retain as internal convenience preference; default Speech Bubbles. |
| manual_selection.last_selection_mode — box | Read/written by workbench store to remember box/bubble/lasso. | KEEP | Retain as internal convenience preference; default Box. |
| manual_selection.ocr_language — ja | Manual OCR reads it, but explicit scanning.source_language can take priority during language sync. | MERGE | Merge into Source language. Manual selection may provide an explicit per-operation override without a second hidden global setting. |

## 9. Non-registry and hidden settings

| Setting/state outside the 48-key registry | Current behavior and evidence | Decision / target |
|---|---|---|
| Saved prompts: folio_saved_prompts_v2 | Stores title/content/enabled/createdAt items. syncPrompts writes localStorage immediately and separately updates the staged master prompt. | MERGE into Translation instructions. One project-scoped source of truth, predictable apply/discard, preserve existing prompt IDs/content. |
| Typer export preferences: includeTyperSymbols, prefixPosition, symbolPosition, textDirection | Persisted in dragonfly44_typer_settings; include-symbols, symbol position and raw export direction are user-visible. prefixPosition is legacy compatibility mapped to symbolPosition. | Keep user-visible export choices. MERGE legacy prefixPosition into symbolPosition. |
| Custom typer list | Each entry has ID, prefix, name, instructions, default marker, color and pinned status; UI edits prefix/name/color/order/delete, but no editor for instructions was found. Typers are used in prompts/render/export; old records retain fallback symbol/color. | KEEP typed categories and stable IDs; REPAIR missing instructions editor or make instructions internal-only. Preserve alias mapping and deleted-typer snapshots. |
| Project memory backend settings | ProjectMemorySettings in src/types/memory.ts includes learning_mode candidate_only, approval_strictness model_inferred_and_conflicts, cross_chapter_learning true, candidate_retention_days 30, context_budget_tokens 2000, conflict_notifications true, auto_merge_policy conservative, history_retention_revisions 50. Registry overlaps five fields but does not write this object. integrityChecker reads candidate_retention_days; no consumer for other fields was found in implementation search. | One source of truth. Keep 30-day retention as an internal cleanup policy until a user need exists. Remove unused conflict_notifications/history-retention fields if no feature consumes them; wire learning/approval/propagation before exposing preferences. |
| Benchmark baseline selection | BaselineStore persists baseline collection and active ID to dragonfly44_bench_baselines_v6 and dragonfly44_bench_active_baseline_v6. Benchmark screen and baseline comparison use this store. | KEEP as internal quality-tool state; do not duplicate with quality.active_baseline_id in Settings. |
| Project/folder/chapter/page list | dragonfly44_folders_v5 with legacy v4 migration. It stores workspace project data, not a preference. | Keep as user data. Exclude from settings cleanup; preserve during any future storage move. |
| Panel and developer-tool geometry | Floating panel layout and diagnostic studio/session values use separate local persistence. | Keep as view/session state; no need to place in core settings. |
| Gemini model profile catalog | Static profile map includes model ID, RPM, TPM, RPD, context window, cost tier and vision capability; source comments call quotas estimates. Queue uses RPM to select fixed wait. | REPLACE quota values as a scheduler source with live/configured quota policy and model capability validation. Keep catalog as internal provider configuration; expose only supported user model choices. |
| Google Drive credential bridge | Electron IPC exposes get/set client ID and API key separately from registry values. | Retain one actual Drive credential flow; do not migrate dead registry fields into it without tracing secure storage. |
| Legacy single-key localStorage aliases | SettingsService imports older keys such as dragonfly44_gemini_api_key and dragonfly44_selected_model into settings v6. | Preserve migration readers through at least one compatibility release; write new values only to new authority after verified import. |

### 9.1 Final user-facing settings proposal

This is a functional settings specification, not a UI mockup.

| Proposed name | Description / tooltip | Default and values | What it controls / consumer | Visibility |
|---|---|---|---|---|
| Gemini API key | “Connect Gemini for visual interpretation, translation, and review.” | Empty until configured; secret string; account/global | Provider credentials; Gemini scheduler. Use OS-protected credential storage in desktop builds. | User-facing, Account |
| AI model | “Choose the available model used for scan interpretation, translation and review. Availability and limits depend on your provider account.” | Default current recommended supported model; values from validated current catalog; advanced custom ID optional | Model/capability selection for scan, translate, review. | User-facing; advanced model list may include custom ID |
| Arabic style | “Choose how elevated or conversational the Arabic reads.” | 1 Casual, 2 Standard, 3 Formal/Dramatic; default 2 | Instruction compiler and Arabic humanizer. | User-facing, Translation |
| Translation style | “Choose literal fidelity, natural localization, or expressive delivery.” | Faithful / Natural / Expressive; default Natural | Translation instruction compiler. | User-facing, Translation |
| Arabic naturalization | “Adjust local smoothing of Arabic rhythm and connective phrasing.” | Off / Light / Standard / Strong; default Standard | Local Arabic humanizer. Replaces separate enabled/intensity controls. | User-facing, Translation |
| Arabic spelling | “Use standard spelling or allow relaxed comic typesetting.” | Correct / Relaxed; default Correct | Translation prompt/humanizer. | User-facing, Translation |
| Translation instructions | “Add project-specific terminology, tone, and series rules. Saved directives apply only when enabled.” | Empty/inactive by default; multiple named text directives; project scope; chapter override only if needed | Prompt compiler and saved prompt library, as one transactional source of truth. | User-facing, Translation |
| Scan quality | “Fast Cloud analyzes each full page. Precision uses local OCR plus visual context checks.” | Fast Cloud / Precision Local OCR + Visual Context; default Fast Cloud | Selects real scan route. Fallback and retries are automatic reliability policies. | User-facing, Scanning |
| Reading order | “Set expected panel/dialogue order. Auto uses layout and visual evidence with a geometric fallback.” | Auto / Manga RTL / Vertical Webtoon / Left-to-right; default Auto | Scanner and reading-order resolver. Must not silently choose OCR language. | User-facing, Scanning |
| Source language | “Select the main text language, or let script detection route OCR. Choose a language when scripts are ambiguous.” | Auto / English / Japanese / Chinese / Korean; default Auto | OCR route and page source-language metadata. Auto must detect before choosing a language-specific OCR route; manual selection override available. | User-facing, Scanning |
| Include sound effects | “Include in-art sound effects and vocalizations in extracted dialogue.” | On / Off; default On | Scan prompts, SFX reconciliation, canvas/list filtering. | User-facing, Scanning |
| Review depth | “Choose how much automated QC to run.” | Quick / Standard / Thorough; default Standard | Explicit evaluator stage selection: local checks vs visual and linguistic passes. Exact mapping must be specified/measured before shipping. | User-facing, Review |
| Project knowledge learning | “Choose whether new series facts are ignored, suggested for approval, or accepted under a validated policy.” | Off / Suggestions / Auto; default Suggestions | Authoritative ProjectMemory service. Do not expose until registry/backend mismatch is repaired and behavior proven. | User-facing, Project |
| Dialogue boxes | “Show interactive bubble boxes on the page.” | On / Off; default On | Canvas overlay. | User-facing, Workspace |
| Panel boundaries | “Show detected panel outlines.” | On / Off; default Off | Canvas overlay. | User-facing, Workspace |
| Review markers | “Show QC markers on the page.” | On / Off; default On | Canvas overlay. | User-facing, Workspace |
| Selection outline size | “Set the visual size of selection outlines and handles.” | Small / Medium / Large; default Medium | Canvas drawing display only. | User-facing, Workspace |
| Dialogue badge size | “Set the size of dialogue order and typer badges.” | Small / Medium / Large; default Small | Canvas display only. | User-facing, Workspace |
| Confirm destructive actions | “Ask for a second confirmation before deleting pages or committing sensitive reorder actions.” | On / Off; default On | Confirmation hook. | User-facing, Workspace |
| Keep tools expanded | “Keep the utility rail open after moving the pointer away.” | On / Off; default Off | Workbench rail. | User-facing, Workspace |
| Export typer symbols | “Include the configured typer symbol in extracted text.” | On / Off; default On | TypeR/raw text exports. | User-facing, Export |
| Typer symbol position | “Place the typer symbol at the beginning or end of the exported line.” | Start / End; default Start | Export compiler. | User-facing, Export |
| Export text direction | “Format raw text lines for right-to-left or left-to-right reading.” | RTL / LTR; default RTL | Raw text export only, not page navigation or OCR order. | User-facing, Export |
| Configured typers | “Define dialogue categories and symbols used in prompts and exports.” | Default built-in categories; users can add/reorder/edit. Preserve ID, name, prefix, instructions and color. | Scanner prompts, selection UI, output labels. Provide editor for custom instructions or make them internal. | User-facing, Advanced Export/Workspace |
| Manual selection OCR language | Per-operation override for selected-region OCR when project Auto is not enough. | Inherit Source language; explicit override English/Japanese/Chinese/Korean | Manual OCR route. No second global language setting. | User-facing in Manual Selection, not global Settings |
| Coordinate diagnostics | “Show developer-only transform and coordinate details.” | Off by default | Canvas diagnostic HUD. Do not claim this is a complete renderer profiler. | Internal/Developer |
| Remember last selection mode and typer | Restores most recently used tool/category. | Box and Speech Bubbles | Manual-selection convenience state. | Internal, not a settings-page control |

### 9.2 Internal policies, not user settings

| Internal policy | Required behavior |
|---|---|
| Provider quotas and concurrency | Per-project/model budget; use actual configured/observed limits and provider response data; no fixed global RPM claim. |
| Backoff and retry | Retry only transient request/stage failures, use bounded exponential backoff with jitter and provider timing metadata. Never rerun OCR because translation alone failed. |
| Gemini fallback | Automatic stage recovery that preserves successful local results and partial statuses; no Fast-mode duplicate toggle. |
| OCR ambiguity/crop escalation | Calibrated confidence by route plus flags/region size; bounded internal crop budget informed by evidence and quota; never discard original OCR text or silently replace it with an unverified alternative. |
| Memory prompt budget | Internal token-aware allocation with hard model limits and context priority; do not expose raw token slider until a measured effect is useful. |
| Memory approval and merge safety | One backend authority, conservative defaults and auditable provenance; do not permit unsupported permissive policy. |
| Benchmark thresholds/baselines | Locked, versioned benchmark suite and approved baseline; hard integrity gates non-overridable. |
| Worker concurrency and image caching | Automatic device/memory-aware bounded worker count, session cache and page-preparation lifetime. |
| Queue state/recovery | Persist per-stage status, attempt, cancellation, source/context fingerprints and failure reason. |
| Model compatibility | Validate current model IDs, vision support, context/output limits and API version before enabling a choice. The provider's live model catalog changes; see [current Gemini model documentation](https://ai.google.dev/gemini-api/docs/models). |

### 9.3 Proposed settings-page organization

1. **Account and Models:** Gemini key, current model. Drive credentials remain with actual Drive connection flow.
2. **Translation:** Arabic style, translation fidelity, naturalization, spelling, and project instruction library.
3. **Scanning:** scan quality, reading order, source language, SFX.
4. **Review:** one working Review depth control.
5. **Project Knowledge:** one learning mode only after service integration.
6. **Workspace:** visible overlays, selection/badge sizes, confirmations, rail behavior.
7. **Text Export:** typer symbols/position/direction and configured typer definitions.
8. **Developer Diagnostics:** coordinate HUD and benchmark controls, separate from ordinary preferences.

No normal settings page should expose RPM, retry count, crop count, raw OCR confidence threshold, WASM thread count, or memory token budgets.

---

# Part III — Migration, compatibility, and implementation plan

## 10. Migration and compatibility risks

| Area | Risk | Required compatibility rule |
|---|---|---|
| Existing projects and page metadata | Moving folders from localStorage could break IDs, chapter order, selected project, draft recovery, or relationship between page IDs and IndexedDB blobs. | Do not couple settings cleanup to folder migration. Preserve project/chapter/page IDs and v4/v5 readers until idempotent verified migration succeeds. |
| IndexedDB v9 data | Schema has separate page_bubbles, page_scans, page_domain_states, scan_run_records, review stores, lore/intelligence and memory stores. There is no cross-store atomic scan commit. | Add fields/stores additively only in implementation. Keep old records readable; migration must preserve original BubbleItem IDs and versioned scan results. |
| In-progress chapters | Current queues are in-memory and do not resume after restart. Existing running records could be left incomplete. | On new coordinator startup, treat old running records as interrupted, preserve page artifacts, and require fingerprint/status validation before resuming. Never duplicate completed translation history. |
| Existing scan results | Existing bubbles may contain manual edits, source corrections, typer assignments, review flags, provenance, original source, geometry and alternatives. | Reconcile with current rescanMerge behavior; never regenerate IDs or overwrite edited fields. Make source/geometry change invalidation explicit and per bubble. |
| Translation records | Old records contain raw/humanized text and history, but not necessarily context/config fingerprints. | Preserve history and visible translation. Mark unknown provenance as legacy; only new runs get source/context/settings fingerprints. Do not auto-retranslate old chapters. |
| Review state | Findings live in canonical review stores and BubbleItem reviewFlags; review uses stale snapshot checks. | Keep finding IDs/statuses and dismissed flags. Do not let a setting removal erase findings. Recompute only on explicit review or known affected source version. |
| Manual selections | Geometry signatures, shape/polygon, stable bubble IDs, OCR status and user-entered text define extraction state. | Preserve exact geometry, signatures, manual_text exemptions and manual translations; shared scheduling must not turn this into full-page OCR. |
| Settings v6 and scoped preferences | Legacy keys, projects, chapter maps and registry IDs may all be persisted; removed keys can remain on disk. | Read old keys; map old IDs/values to new settings; preserve global/project scope; archive unrecognized values safely. Do not mark an apply successful if any field failed. |
| Prompt directives | Prompt library persists immediately under a separate key while master prompt values use staged registry apply. | Merge library and master text without losing titles/content/active selection; provide deterministic precedence and one apply/discard transaction. |
| Model IDs and credentials | Static model IDs can become unsupported; model changes affect prompts, quotas and existing operation records. API keys currently persist in renderer localStorage and appear in URL query strings. | Keep each historical operation's model ID; validate before new dispatch; migrate credentials through protected IPC and verify before deleting legacy values. Never silently switch a custom model to default. |
| Typer configuration | IDs are embedded in scan records/exported text; aliases and deleted-type snapshots protect old records. | Preserve typer IDs, alias map, prefixes, colors, symbols and snapshots. Convert old prefixPosition to symbolPosition once, idempotently. |
| Benchmark baselines | User-selected baseline is stored separately from registered quality.active_baseline_id. Current baseline has claims unrelated to a real source-page corpus. | Keep baseline identity in benchmark tool; version dataset and report. Do not treat synthetic baseline scores as production OCR qualification. |

## 11. Phased implementation sequence and verification gates

This is a proposal only; no implementation has been started.

### Phase 0 — Establish evidence

- Curate the rights-cleared representative corpus and gold labels.
- Capture current cold/warm page and chapter baselines, all request stages, full payload bytes, queue wait/cooldown, persistence, UI commits, memory, errors and quality.
- Record current output contracts: IDs, geometry normalization, reading order, manual edits, review flags, translation history and partial statuses.

**Gate:** A reproducible baseline can be rerun on the same environment, and report data separates model time, local work, waits, persistence and UI.

### Phase 1 — Correct observability and scheduling contracts

- Introduce shared stage/request tracing and a single provider scheduler used by scan, review, manual and retry paths.
- Use dynamic project/model budgets, bounded concurrency, transient-only retries, server retry information and stage-specific retry.
- Retain the existing page-at-a-time workflow initially so performance change is attributable.

**Gate:** With mixed workflows, scheduler respects live quota; failed translation can retry without repeating local OCR or visual interpretation.

### Phase 2 — Persist OCR-ready stage results

- Define versioned OCR artifact and commit boundary using existing page/domain stores where possible; add only necessary additive schema.
- Confirm geometry, stable IDs, source revisions, settings/model provenance, OCR alternatives and partial statuses.
- Add stale-input guard before any stage write.

**Gate:** Current Scan Page and Scan All produce equivalent IDs, boxes, order, source text, translations, manual edits and review state on gold corpus.

### Phase 3 — Decouple local OCR producer and cloud consumer

- Run local OCR on the next page while prior pages wait for or perform cloud work.
- Keep one OCR worker initially; bounded rate-aware Gemini concurrency based on measured capacity.
- Translation consumes only committed OCR-ready artifacts with context captured at dispatch. Add backpressure when API queue or memory is saturated.

**Gate:** Measured chapter makespan improves at matched output quality; no stale overwrite, quota spike, unbounded memory, dropped page, or hidden partial result. Include pause/cancel/restart.

### Phase 4 — Bring manual workflows and review under the scheduler

- Share request budgeting, progress model and durable attempts, but keep manual crop selection semantics and shared review evaluator.
- Batch page persistence for manual translation while reporting individual bubble outcomes.
- Keep chapter continuity as a dependent post-stage.

**Gate:** Extract Page/All, Translate Page/All and Review Page/All preserve selection boundaries, scope parity, exact IDs and failure isolation.

### Phase 5 — Reduce redundant preparation and UI work

- Reuse one bounded page preparation, remove duplicate saves, virtualize actual large lists, and render thumbnail-sized derivatives/cache rather than opening every full original Blob.
- Optimize ONNX batching only after Phase 0 shows detector/crop time is a top contributor.

**Gate:** Report each reduced read/decode/write/render operation and compare quality/memory on long pages.

### Phase 6 — Settings consolidation and safe migration

- First move to one authoritative value per preference and wire only settings with real runtime consumers.
- Migrate saved prompts, custom typers, project memory values, model preferences and key storage without dropping scope or content.
- Remove inert registry fields only after migration proves legacy values are safely handled; preserve hidden convenience state internally.

**Gate:** Upgrade existing profiles/projects from each legacy store, close/reopen, compare effective values, prompt behavior, typers, secrets, project memory and benchmark baselines.

### Phase 7 — Optional request-count ablations

- Compare current two-request visual-plus-translation workflow against candidate consolidated prompts or cached provider file references.
- Measure ambiguous OCR, bubble classification, order, speaker/tone, translation completeness and human Arabic quality blind to variant.

**Gate:** Adopt only if review shows no material quality regression and measured chapter gain justifies added complexity.

---

## Source evidence index

Line numbers refer to the audited working tree on 18 December 2026.

- Entry points and state: src/App.tsx:1–150; src/components/Workbench/Workbench.tsx:810–850, 565–630; src/store/workbenchStore.ts:1667–1779, 1908–1960.
- Queue and retry: src/lib/scanQueue.ts:121–190, 245–340, 375–520.
- Scan orchestration and persistence: src/lib/geminiScan.ts:216–380, 373–450, 520–620; src/services/db.ts:42–120, 415–485, 568–610, 1274–1365.
- Direct Gemini and translation payloads: src/lib/mangaScanner.ts:120–240; src/lib/hybridScan.ts:667–780, 959–1060, 1260–1385, 1640–1675; src/lib/cropRetry.ts:167–270; src/lib/batchTranslation.ts:145–230.
- Worker and ONNX path: src/lib/localOcr/localOcrEngine.ts:150–190, 620–700; src/lib/localOcr/ocrWorker.ts:245–500; src/lib/localOcr/ocrRunner.ts:1020–1060.
- Manual selection: src/features/manual-selection/services/manualActionsService.ts:150–405, 419–590; src/features/manual-selection/ocr/manualOcrService.ts:150–250, 426–600; src/features/manual-selection/translation/manualTranslationService.ts:116–180, 200–480.
- Review: src/lib/reviewOrchestrator.ts:55–210, 215–320; src/lib/reviewEngine.ts:497–535.
- Image ingestion and UI: src/services/fileIngestion.ts:175–260; src/components/PageThumbnail.tsx:1–110; src/components/Workbench/VirtualizedDialogueList.tsx:1–110; src/components/Workbench/Workbench.tsx:760–795.
- Settings and persistence: src/services/settings/settingsRegistry.ts:1–1000; src/services/settings/settingsService.ts:1–180, 190–260, 390–460; src/components/Settings/SettingsModal.tsx:20–180; src/components/Settings/views/ScanningView.tsx:1–180; src/components/Settings/views/PromptsView.tsx:35–170; src/types/typers.ts:1–260; src/types/memory.ts:365–390; src/services/projectMemory.ts:175–190; src/services/benchmark/baselineStore.ts:1–110.
- Benchmarks and diagnostics: src/services/benchmark/benchmarkRunner.ts:1–220, 320–430; benchmark/README.md; benchmark/models/rtDetrAdapter.ts; benchmark/models/koharuAdapter.ts; src/lib/diagnosticTap.ts:60–160.
- Provider references: [Gemini rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), [Gemini retry strategy](https://ai.google.dev/gemini-api/docs/troubleshooting), [Gemini models](https://ai.google.dev/gemini-api/docs/models).

## Audit limits and change boundary

This is a static source audit of the current working tree. No representative page corpus, captured runtime trace, or valid production benchmark report was present, so this audit makes no measured chapter-speed claim. No application benchmark or test suite was run. Current git status already contained numerous uncommitted changes, including scan, OCR, translation, settings and test files; none were modified by this audit. The only intended workspace addition is this report.
