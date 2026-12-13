import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(file, "utf8");
const local = read("src/lib/local-ai.ts");
const localNetwork = read("src/lib/local-network.ts");
const settings = read("src/components/AiLocalModeSettings.tsx");
const ollamaSetup = read("scripts/configure-ollama-for-pace.ps1");
const aiSettings = read("src/components/AiSettings.tsx");
const coachRoute = read("src/routes/ai.$agentType.$conversationId.tsx");
const dailyNutrition = read("src/components/NutritionDailyAiChat.tsx");
const nutritionRoute = read("src/routes/nutrition.tsx");
const scan = read("src/routes/scan.tsx");
const provider = read("src/lib/ai-provider.server.ts");
const progression = read("src/lib/sport-progression.server.ts");
const nutritionEngine = read("src/lib/nutrition-engine.ts");
const nutritionAiServer = read("src/lib/nutrition-ai.functions.ts");
const aiConsentServer = read("src/lib/ai-consent.server.ts");
const sportProgressionRoute = read("src/routes/sport.tsx");
const sportProgressionServer = read("src/lib/sport-progression.server.ts");
const sportProgressionFunction = read("src/lib/sport-progression.functions.ts");
const productSearch = read("src/lib/openfoodfacts.ts");



// Local AI must use the authenticated loopback Ollama endpoint and never
// expose an API key to the browser or default to a cloud fallback.
assert.match(local, /http:\/\/127\.0\.0\.1:11434/);
assert.match(local, /qwen3\.5:9b/);
assert.match(local, /\/api\/tags/);
assert.match(local, /\/api\/chat/);
assert.match(local, /function safeLocalUrl/);
assert.match(local, /from "\.\/local-network"/);
assert.match(local, /getOllamaTargetAddressSpace\(hostname\)/);
assert.match(localNetwork, /function isPrivateIpv4/);
assert.match(localNetwork, /function isPrivateIpv6/);
assert.match(local, /targetAddressSpace/);
assert.match(local, /targetAddressSpace: "local" \| "loopback"/);
assert.match(local, /même Wi-Fi privé[\s\S]*script a été lancé avec -AllowLan[\s\S]*Accès au réseau local/);
assert.match(settings, /Accès au réseau local/);
assert.match(local, /isAllowedOllamaHostname\(hostname\)/);
assert.match(local, /10\/8/);
assert.match(local, /172\.16\/12/);
assert.match(ollamaSetup, /\[switch\]\$AllowLan/);
assert.match(ollamaSetup, /OLLAMA_HOST.*0\.0\.0\.0:11434/);
assert.match(ollamaSetup, /-Profile Private -RemoteAddress LocalSubnet/);
assert.match(ollamaSetup, /Ollama n'a pas d'authentification API intégrée/);
assert.match(ollamaSetup, /Never configure router port forwarding/);
assert.match(ollamaSetup, /Where-Object \{ \$_ -and \$_ -ne "\*" \}/);
assert.match(ollamaSetup, /GetEnvironmentVariable\("OLLAMA_HOST", "User"\) -eq "0\.0\.0\.0:11434"/);
assert.match(settings, /IP_PRIVEE_DU_PC:11434/);
assert.match(settings, /-AllowLan/);
assert.match(local, /localhost/);
assert.match(local, /OLLAMA_ORIGINS/);
assert.match(local, /generateLocalFoodVision/);
assert.match(local, /generateLocalNutritionDraft/);
assert.match(local, /generateLocalBuildTask/);
assert.match(local, /localBuildTaskSchema/);
assert.match(local, /format: "json"/);
assert.match(settings, /testLocalAiConnection/);
assert.match(aiSettings, /testLocalAiConnection/);

// A local selection cannot silently route a nonlocal action to Vercel AI Gateway.
assert.match(local, /pace.ai.local.build.enabled/);
assert.match(local, /type LocalAiAgent = "coach" \| "build"/);
assert.match(local, /getLocalAiProfile\(agent: LocalAiAgent = "coach"\)/);
assert.ok(aiSettings.includes("setLocalAiEnabled(true, agentType)"));
assert.ok(aiSettings.includes("setLocalAiEnabled(false, agentType)"));
assert.match(aiSettings, /isLocalAiEnabled\("coach"\)/);
assert.match(aiSettings, /isLocalAiEnabled\("build"\)/);
assert.doesNotMatch(aiSettings, /getAiLocalSources|saveAiLocalSource/);
assert.match(settings, /isLocalAiEnabled\("coach"\)/);
assert.doesNotMatch(settings, /getAiLocalSources|saveAiLocalSource/);
assert.match(settings, /PaceOrigin/);
// Provider settings must not require the privileged Supabase key when no
// active agent is configured for BYOK; local/Pace mode uses the user client.
assert.match(provider, /prefs\?\.coach_ai_source === "byok" \|\| prefs\?\.build_ai_source === "byok"/);

assert.ok(coachRoute.includes("Si le profil est Coach") && coachRoute.includes("BUILD IA"));
assert.match(coachRoute, /Si le profil est Coach[\s\S]*BUILD IA/);
assert.match(coachRoute, /Cette demande nécessite une action ou une lecture des données Pace/);
assert.match(coachRoute, /if \(localMode\)/);
assert.match(coachRoute, /generateLocalBuildTask/);
assert.ok(coachRoute.includes("/\\b(?:crée|créer|ouvre|ouvrir"), "BUILD task intent detection must use real JavaScript word-boundary tokens");
assert.match(local, /generateLocalAi\(\s*messages: LocalAiMessage\[\],\s*agent: LocalAiAgent = "coach"/);
assert.match(local, /if \(!isLocalAiEnabled\(agent\)\)/, "local text generation must validate the selected agent");
assert.ok(coachRoute.includes("], agentType);"), "the chat must pass Coach or BUILD as the local AI agent");
assert.match(local, /isLocalAiEnabled\("build"\)[\s\S]*Le mode IA locale n’est pas activé|Active d’abord BUILD IA local/);
assert.match(coachRoute, /const confirmLocalBuildTask = async/);
assert.ok(coachRoute.includes('from("development_tasks")'));
assert.ok(coachRoute.includes("Créer la tâche"));
assert.match(coachRoute, /Brouillon de tâche préparé localement/);
assert.match(provider, /Cette action serveur est désactivée en mode local/);
assert.doesNotMatch(provider, /AI Local source is browser-only; using Pace Cloud/);
assert.match(provider, /Aucun basculement Cloud automatique n’a été effectué/);

// Nutrition daily chat and photo vision must use Ollama in local mode.
assert.match(dailyNutrition, /isLocalAiEnabled\(\)/);
assert.match(dailyNutrition, /generateLocalNutritionDraft/);
assert.match(dailyNutrition, /generateLocalAi/);
assert.match(dailyNutrition, /addNutritionItem\(/);
assert.match(dailyNutrition, /Confirmer l’ajout/);
assert.match(scan, /generateLocalFoodVision/);
assert.match(scan, /if \(isLocalAiEnabled\(\)\)/);
assert.match(scan, /const vision = await generateLocalFoodVision/);
assert.doesNotMatch(nutritionAiServer, /\\bgateway\\s*\\(/, "Nutrition photo analysis must not require Vercel AI Gateway billing");
assert.match(nutritionAiServer, /const key = process\\.env\\.GEMINI_API_KEY\\?\\.trim\\(\\)/, "Nutrition cloud inference must use the server-side Gemini key");
assert.match(nutritionAiServer, /createGoogleGenerativeAI\\(\\{ apiKey: key \\}\\)/, "Nutrition must call Google directly with the server-side key");
assert.match(nutritionAiServer, /Active Ollama local sur cet appareil/, "Preview without a Gemini key must direct users to local inference");
assert.match(nutritionRoute, /isLocalAiEnabled\("coach"\)/);
assert.match(nutritionRoute, /generateLocalFoodVision\(analysisFile\)/);
assert.match(nutritionRoute, /if \(isLocalAiEnabled\("coach"\)\)[\s\S]*?generateLocalFoodVision\(analysisFile\)[\s\S]*?else \{/);
assert.match(nutritionRoute, /storage\.from\("nutrition-ai"\)\.upload/);
assert.match(nutritionRoute, /analyzePhoto\(\{ data: \{ storagePath \} \}\)/);


// Progression can still be calculated from actual training history without a
// paid provider; the deterministic fallback is persisted on provider failure.
assert.match(progression, /function fallbackTarget/);
assert.match(progression, /IA indisponible, fallback déterministe/);

// The food catalog is searched as reference data at query time; it is not
// represented as model fine-tuning or fabricated product training.
assert.match(productSearch, /searchProductsByName/);
assert.match(productSearch, /https:\/\/search\.openfoodfacts\.org\/search/);
assert.match(productSearch, /method: "POST"/);
assert.match(productSearch, /q: term/);
assert.match(productSearch, /page_size: requestedSize/);
assert.match(productSearch, /is_count_exact/);
assert.ok(productSearch.includes("brand: Array.isArray(p.brands)"));


// Local photo inference still uses the user's authenticated Supabase session
// for reference lookups. It must not depend on a privileged server key.
assert.doesNotMatch(nutritionEngine, /supabaseAdmin/);
assert.match(nutritionEngine, /type NutritionClient = SupabaseClient<Database>/);
assert.match(nutritionAiServer, /findDishReference\(parsed\.dish_name, context\.supabase\)/);
assert.match(nutritionAiServer, /calculateReferenceBasedNutrition\([\s\S]*context\.supabase\)/);
assert.match(nutritionAiServer, /hasCurrentAiProcessingConsent\(context\.supabase, context\.userId\)/);
assert.match(aiConsentServer, /\.from\("consent_records"\)[\s\S]*\.eq\("consent_type", "ai_processing"\)/);
assert.match(sportProgressionRoute, /localOnly: isLocalAiEnabled\("coach"\)/);
assert.match(sportProgressionFunction, /localOnly: z\.boolean\(\)\.optional\(\)\.default\(false\)/);
assert.match(sportProgressionServer, /if \(data\.localOnly\) \{[\s\S]*return \{ targets: fallback, source: "fallback" as const \};[\s\S]*const runtime = await getAiRuntimeConfig/);



console.log("local-ai-contract-test: PASS");
