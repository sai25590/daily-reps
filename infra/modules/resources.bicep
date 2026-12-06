param location string
param tags object
param resourceToken string
param principalId string
param graphApiVersion string
param whatsappPhoneNumberId string
@secure()
param whatsappAccessToken string
@secure()
param whatsappAppSecret string
@secure()
param whatsappVerifyToken string
@secure()
param apiKey string
param apiImageName string
param workerImageName string

var placeholderImage = 'mcr.microsoft.com/k8se/quickstart:latest'

var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  serviceBusDataSender: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39'
  serviceBusDataReceiver: '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'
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

// ---------- Service Bus ----------
resource sb 'Microsoft.ServiceBus/namespaces@2021-11-01' = {
  name: 'sb-${resourceToken}'
  location: location
  tags: tags
  sku: { name: 'Standard', tier: 'Standard' } // Standard needed for duplicate detection
  properties: { disableLocalAuth: true }
}

resource queues 'Microsoft.ServiceBus/namespaces/queues@2021-11-01' = [
  for q in ['outbound', 'inbound']: {
    parent: sb
    name: q
    properties: {
      maxDeliveryCount: 10
      lockDuration: 'PT1M'
      requiresDuplicateDetection: true
      duplicateDetectionHistoryTimeWindow: 'PT1H'
      deadLetteringOnMessageExpiration: true
      defaultMessageTimeToLive: 'P1D'
    }
  }
]

var sbRoleIds = [roles.serviceBusDataSender, roles.serviceBusDataReceiver]

resource sbRolesApp 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for role in sbRoleIds: {
    scope: sb
    name: guid(sb.id, identity.id, role)
    properties: {
      principalId: identity.properties.principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
    }
  }
]

resource sbRolesUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for role in (empty(principalId) ? [] : sbRoleIds): {
    scope: sb
    name: guid(sb.id, principalId, role)
    properties: {
      principalId: principalId
      principalType: 'User'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
    }
  }
]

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

resource cosmosContainers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = [
  for c in ['messages', 'contacts']: {
    parent: cosmosDb
    name: c
    properties: { resource: { id: c, partitionKey: { paths: ['/id'], kind: 'Hash' } } }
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

var commonEnv = [
  { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
  { name: 'LOG_LEVEL', value: 'info' }
  { name: 'GRAPH_API_VERSION', value: graphApiVersion }
  { name: 'WHATSAPP_PHONE_NUMBER_ID', value: whatsappPhoneNumberId }
  { name: 'WHATSAPP_ACCESS_TOKEN', secretRef: 'whatsapp-access-token' }
  { name: 'WHATSAPP_APP_SECRET', secretRef: 'whatsapp-app-secret' }
  { name: 'WHATSAPP_VERIFY_TOKEN', secretRef: 'whatsapp-verify-token' }
  { name: 'API_KEY', secretRef: 'api-key' }
  { name: 'QUEUE_DRIVER', value: 'servicebus' }
  { name: 'SERVICEBUS_NAMESPACE', value: '${sb.name}.servicebus.windows.net' }
  { name: 'STORE_DRIVER', value: 'cosmos' }
  { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
  { name: 'COSMOS_DATABASE', value: cosmosDb.name }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
]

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
    env: concat(commonEnv, [{ name: 'ROLE', value: 'api' }, { name: 'PORT', value: '8080' }])
    ingressExternal: true
    // Keep one replica warm so Meta's webhook calls never hit a cold start.
    minReplicas: 1
    maxReplicas: 5
    scaleRules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
  }
  dependsOn: [acrPull, kvSecretsUser, secrets, sbRolesApp]
}

module worker 'containerapp.bicep' = {
  name: 'ca-worker'
  params: {
    name: 'ca-worker-${resourceToken}'
    location: location
    tags: union(tags, { 'azd-service-name': 'worker' })
    environmentId: cae.id
    identityId: identity.id
    registryServer: acr.properties.loginServer
    image: empty(workerImageName) ? placeholderImage : workerImageName
    secrets: kvSecretRefs
    env: concat(commonEnv, [{ name: 'ROLE', value: 'worker' }])
    ingressExternal: false
    minReplicas: 1
    maxReplicas: 5
    scaleRules: [
      for q in ['outbound', 'inbound']: {
        name: 'sb-${q}'
        custom: {
          type: 'azure-servicebus'
          identity: identity.id
          metadata: { namespace: sb.name, queueName: q, messageCount: '20' }
        }
      }
    ]
  }
  dependsOn: [acrPull, kvSecretsUser, secrets, sbRolesApp, cosmosRoleApp]
}

output acrLoginServer string = acr.properties.loginServer
output apiUrl string = 'https://${api.outputs.fqdn}'
output serviceBusFqdn string = '${sb.name}.servicebus.windows.net'
output cosmosEndpoint string = cosmos.properties.documentEndpoint
output keyVaultName string = kv.name
