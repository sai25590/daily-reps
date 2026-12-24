param location string
param tags object
param resourceToken string
param principalId string
param graphApiVersion string
param whatsappPhoneNumberId string
param whatsappTodoPhoneNumberId string
@secure()
param whatsappAccessToken string
@secure()
param whatsappAppSecret string
@secure()
param whatsappVerifyToken string
@secure()
param apiKey string
param apiImageName string

var placeholderImage = 'mcr.microsoft.com/k8se/quickstart:latest'

var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  openAiUser: '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd' // Cognitive Services OpenAI User: call models, nothing else
  blobDataContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe' // Storage Blob Data Contributor: upload the GIFs
}

// ---------- Monitoring ----------
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${resourceToken}'
  location: location
  tags: tags
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${resourceToken}'
  location: location
  tags: tags
  kind: 'web'
  properties: { Application_Type: 'web', WorkspaceResourceId: logs.id }
}

// ---------- Identity ----------
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-${resourceToken}'
  location: location
  tags: tags
}

// ---------- Container registry ----------
resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: take('cr${resourceToken}', 50)
  location: location
  tags: tags
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: acr
  name: guid(acr.id, identity.id, roles.acrPull)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull)
  }
}

// ---------- Key Vault (secrets) ----------
resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-${resourceToken}'
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
  }
}

var secretValues = {
  'whatsapp-access-token': whatsappAccessToken
  'whatsapp-app-secret': whatsappAppSecret
  'whatsapp-verify-token': whatsappVerifyToken
  'api-key': apiKey
}

resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [
  for s in items(secretValues): {
    parent: kv
    name: s.key
    properties: { value: s.value }
  }
]

resource kvSecretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: kv
  name: guid(kv.id, identity.id, roles.keyVaultSecretsUser)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.keyVaultSecretsUser)
  }
}

// ---------- Cosmos DB (serverless) ----------
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' = {
  name: 'cosmos-${resourceToken}'
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    locations: [{ locationName: location, failoverPriority: 0 }]
    capabilities: [{ name: 'EnableServerless' }]
    disableLocalAuth: true
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
  }
}

resource cosmosDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmos
  name: 'whatsapp'
  properties: { resource: { id: 'whatsapp' } }
}

// inbox / outbox hold work in progress (src/work/runner.ts). Items expire 30 days after their last change.
var cosmosContainerSpecs = [
  { name: 'messages', ttl: 0 }
  { name: 'contacts', ttl: 0 }
  { name: 'pacts', ttl: 0 }
  { name: 'plans', ttl: 0 }
  { name: 'checkins', ttl: 0 }
  { name: 'goals', ttl: 0 }
  { name: 'inbox', ttl: 30 * 24 * 3600 }
  { name: 'outbox', ttl: 30 * 24 * 3600 }
]

resource cosmosContainers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = [
  for c in cosmosContainerSpecs: {
    parent: cosmosDb
    name: c.name
    properties: {
      resource: union(
        { id: c.name, partitionKey: { paths: ['/id'], kind: 'Hash' } },
        c.ttl > 0 ? { defaultTtl: c.ttl } : {}
      )
    }
  }
]

// Built-in "Cosmos DB Built-in Data Contributor" data-plane role.
var cosmosContributor = '${cosmos.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'

resource cosmosRoleApp 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = {
  parent: cosmos
  name: guid(cosmos.id, identity.id, 'data-contributor')
  properties: { principalId: identity.properties.principalId, roleDefinitionId: cosmosContributor, scope: cosmos.id }
}

resource cosmosRoleUser 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = if (!empty(principalId)) {
  parent: cosmos
  name: guid(cosmos.id, principalId, 'data-contributor')
  properties: { principalId: principalId, roleDefinitionId: cosmosContributor, scope: cosmos.id }
}

// ---------- Azure OpenAI ----------
// Sold by Microsoft directly (not through Marketplace), so it works on credit subscriptions.
// Keys are disabled: the app signs in with its managed identity, you with `az login`.
resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: 'oai-${resourceToken}'
  location: location
  tags: tags
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: {
    customSubDomainName: 'oai-${resourceToken}'
    publicNetworkAccess: 'Enabled'
    disableLocalAuth: true
  }
}

// DataZoneStandard keeps processing in the US data zone. Capacity is a rate limit in thousands of tokens
// per minute, not a reservation: billing is per token used. Deployments on one account go one at a time.
resource plannerModel 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'gpt-5.5' // writes the weekly plan (PLANNER_MODEL)
  sku: { name: 'DataZoneStandard', capacity: 50 }
  properties: {
    model: { format: 'OpenAI', name: 'gpt-5.5', version: '2026-04-24' }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

// Draws the middle pose for each exercise animation (scripts/animations/make.py, README 3.7). Used only when
// that script runs on your PC, never by the app. GlobalStandard is the only way this model is offered;
// capacity 1 allows about one image a minute, billed per image.
resource imageModel 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'gpt-image-2.5-sunburst'
  sku: { name: 'GlobalStandard', capacity: 1 }
  properties: {
    model: { format: 'OpenAI', name: 'gpt-image-2.5-sunburst', version: '2026-09-08' }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
  dependsOn: [plannerModel]
}

resource openAiUserApp 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: openai
  name: guid(openai.id, identity.id, roles.openAiUser)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.openAiUser)
  }
}

resource openAiUserYou 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(principalId)) {
  scope: openai
  name: guid(openai.id, principalId, roles.openAiUser)
  properties: {
    principalId: principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.openAiUser)
  }
}

// ---------- Exercise GIFs (README 4) ----------
// The how-to GIFs the workout page shows. Anyone with a GIF's exact URL can load it (the page needs that);
// the container can't be listed. Uploaded once by scripts/import-exercises.ts with your az login identity.
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'st${resourceToken}'
  location: location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    allowBlobPublicAccess: true
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource gifContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'exercise-gifs'
  properties: { publicAccess: 'Blob' }
}

resource blobDataYou 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(principalId)) {
  scope: storage
  name: guid(storage.id, principalId, roles.blobDataContributor)
  properties: {
    principalId: principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataContributor)
  }
}

// ---------- Container Apps ----------
resource cae 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'cae-${resourceToken}'
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: { customerId: logs.properties.customerId, sharedKey: logs.listKeys().primarySharedKey }
    }
  }
}

var kvSecretRefs = [
  for s in items(secretValues): {
    name: s.key
    keyVaultUrl: 'https://${kv.name}${environment().suffixes.keyvaultDns}/secrets/${s.key}'
    identity: identity.id
  }
]

var appEnv = [
  { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
  { name: 'LOG_LEVEL', value: 'info' }
  { name: 'GRAPH_API_VERSION', value: graphApiVersion }
  { name: 'WHATSAPP_PHONE_NUMBER_ID', value: whatsappPhoneNumberId }
  { name: 'WHATSAPP_TODO_PHONE_NUMBER_ID', value: whatsappTodoPhoneNumberId }
  { name: 'WHATSAPP_ACCESS_TOKEN', secretRef: 'whatsapp-access-token' }
  { name: 'WHATSAPP_APP_SECRET', secretRef: 'whatsapp-app-secret' }
  { name: 'WHATSAPP_VERIFY_TOKEN', secretRef: 'whatsapp-verify-token' }
  { name: 'API_KEY', secretRef: 'api-key' }
  { name: 'STORE_DRIVER', value: 'cosmos' }
  { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
  { name: 'COSMOS_DATABASE', value: cosmosDb.name }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
  { name: 'AZURE_OPENAI_ENDPOINT', value: openai.properties.endpoint }
  { name: 'PLANNER_MODEL', value: plannerModel.name }
  // The goal templates approved in WhatsApp Manager (README 1.2); add summary once goals_summary is Active
  { name: 'GOALS_TEMPLATES', value: 'focus,checkin' }
]

// The one app: webhooks, /api/notifications, /internal/tick and all processing. Still named "api" so its
// URL (registered with Meta as the webhook) and the azd service name stay the same.
module api 'containerapp.bicep' = {
  name: 'ca-api'
  params: {
    name: 'ca-api-${resourceToken}'
    location: location
    tags: union(tags, { 'azd-service-name': 'api' })
    environmentId: cae.id
    identityId: identity.id
    registryServer: acr.properties.loginServer
    image: empty(apiImageName) ? placeholderImage : apiImageName
    secrets: kvSecretRefs
    env: concat(appEnv, [{ name: 'PORT', value: '8080' }])
    ingressExternal: true
    // Keep one replica warm so Meta's webhook calls never hit a cold start.
    minReplicas: 1
    maxReplicas: 5
    scaleRules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
  }
  dependsOn: [acrPull, kvSecretsUser, secrets, cosmosRoleApp]
}

// ---------- Scheduled job ----------
// Every 15 minutes (UTC), start a container from the app image that calls POST /internal/tick and exits.
// The app then retries pending inbox/outbox work. Skipped until an app image exists (first provision).
resource tickJob 'Microsoft.App/jobs@2025-01-01' = if (!empty(apiImageName)) {
  name: 'job-tick-${resourceToken}'
  location: location
  tags: tags
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identity.id}': {} } }
  properties: {
    environmentId: cae.id
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: '*/15 * * * *', parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: 600
      replicaRetryLimit: 1
      secrets: filter(kvSecretRefs, s => s.name == 'api-key')
      registries: [{ server: acr.properties.loginServer, identity: identity.id }]
    }
    template: {
      containers: [
        {
          name: 'tick'
          image: apiImageName
          command: ['node', 'dist/tick.js']
          env: [
            { name: 'TICK_URL', value: 'https://${api.outputs.fqdn}/internal/tick' }
            { name: 'API_KEY', secretRef: 'api-key' }
          ]
          resources: { cpu: json('0.25'), memory: '0.5Gi' }
        }
      ]
    }
  }
  dependsOn: [acrPull, kvSecretsUser, secrets]
}

output acrLoginServer string = acr.properties.loginServer
output apiUrl string = 'https://${api.outputs.fqdn}'
output cosmosEndpoint string = cosmos.properties.documentEndpoint
output keyVaultName string = kv.name
output openAiEndpoint string = openai.properties.endpoint
output exerciseGifsUrl string = '${storage.properties.primaryEndpoints.blob}${gifContainer.name}'
