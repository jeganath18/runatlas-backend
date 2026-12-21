terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 4.0" }
  }
}
variable "subscription_id" { type = string }
variable "region" { type = string }
variable "resource_group" { type = string }
variable "private_subnet_id" { type = string }
variable "ssh_public_key" { type = string }
variable "pools" {
  type = map(object({
    image_id = string
    sku      = string
  }))
}
provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
}
resource "azurerm_linux_virtual_machine_scale_set" "atlas" {
  for_each                        = var.pools
  name                            = each.key
  resource_group_name             = var.resource_group
  location                        = var.region
  sku                             = each.value.sku
  instances                       = 0
  source_image_id                 = each.value.image_id
  admin_username                  = "atlasops"
  disable_password_authentication = true
  upgrade_mode                    = "Manual"
  admin_ssh_key {
    username   = "atlasops"
    public_key = var.ssh_public_key
  }
  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "StandardSSD_LRS"
  }
  network_interface {
    name    = "atlas-private"
    primary = true
    ip_configuration {
      name      = "primary"
      primary   = true
      subnet_id = var.private_subnet_id
    }
  }
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [instances]
  }
}
