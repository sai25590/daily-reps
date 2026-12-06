targetScope = 'subscription'

@minLength(1)
@maxLength(64)
@description('azd environment name; used to name the resource group and derive resource names.')
param environmentName string

@minLength(1)
param location string

@description('Object id of the deploying user. Grants local-dev access to Service Bus and Cosmos. Optional.')
param principalId string = ''

param graphApiVersion string = 'v23.0'
param whatsappPhoneNumberId string

@secure()
param whatsappAccessToken string
@secure()
param whatsappAppSecret string
@secure()
param whatsappVerifyToken string
@secure()
param apiKey string

@description('Set by azd after the first deploy so re-provisioning keeps the running image.')
param apiImageName string = ''
param workerImageName string = ''

var tags = { 'azd-env-name': environmentName }

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: 'rg-${environmentName}'
  location: location
  tags: tags
}

module resources 'modules/resources.bicep' = {
  name: 'resources'
  scope: rg
  params: {
    location: location
    tags: tags
    resourceToken: toLower(uniqueString(subscription().id, environmentName, location))
    principalId: principalId
    graphApiVersion: graphApiVersion
    whatsappPhoneNumberId: whatsappPhoneNumberId
    whatsappAccessToken: whatsappAccessToken
    whatsappAppSecret: whatsappAppSecret
    whatsappVerifyToken: whatsappVerifyToken
    apiKey: apiKey
    apiImageName: apiImageName
    workerImageName: workerImageName
  }
}

output AZURE_RESOURCE_GROUP string = rg.name
output AZURE_CONTAINER_REGISTRY_ENDPOINT string = resources.outputs.acrLoginServer
output API_URL string = resources.outputs.apiUrl
output WEBHOOK_URL string = '${resources.outputs.apiUrl}/webhooks/whatsapp'
output SERVICEBUS_NAMESPACE string = resources.outputs.serviceBusFqdn
output COSMOS_ENDPOINT string = resources.outputs.cosmosEndpoint
output KEY_VAULT_NAME string = resources.outputs.keyVaultName
