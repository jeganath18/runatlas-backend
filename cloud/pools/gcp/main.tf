terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "~> 7.0" }
  }
}
variable "project" { type = string }
variable "zone" { type = string }
variable "pools" { type = map(string) }
provider "google" {
  project = var.project
  zone    = var.zone
}
resource "google_compute_instance_group_manager" "atlas" {
  for_each           = var.pools
  name               = each.key
  base_instance_name = each.key
  zone               = var.zone
  target_size        = 0
  version {
    instance_template = each.value
  }
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [target_size]
  }
}
