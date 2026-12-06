#!/bin/sh
# azd preprovision hook: look up the image the app runs now and store it as SERVICE_API_IMAGE_NAME,
# so `azd provision` keeps that image (and gives it to the scheduled job) instead of an older one.
# CI deploys new images without updating your local azd environment, so the stored value goes stale.
# On a first provision there is no app yet; the value stays empty and Bicep uses a placeholder.
rg="${AZURE_RESOURCE_GROUP:-rg-$AZURE_ENV_NAME}"
img=$(az containerapp list -g "$rg" --query "[?tags.\"azd-service-name\"=='api'].properties.template.containers[0].image | [0]" -o tsv 2>/dev/null)
case "$img" in
  *azurecr.io/*) azd env set SERVICE_API_IMAGE_NAME "$img" && echo "Keeping the running image: $img" ;;
  *) echo "No deployed app image found; provisioning with the placeholder image." ;;
esac
