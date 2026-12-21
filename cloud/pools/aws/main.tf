terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}
variable "region" { type = string }
variable "pools" {
  type = map(object({
    launch_template_id = string
    launch_version     = string
    private_subnets    = list(string)
    max                = number
  }))
}
provider "aws" { region = var.region }

resource "aws_autoscaling_group" "atlas" {
  for_each            = var.pools
  name                = each.key
  min_size            = 0
  max_size            = each.value.max
  desired_capacity    = 0
  vpc_zone_identifier = each.value.private_subnets
  launch_template {
    id      = each.value.launch_template_id
    version = each.value.launch_version
  }
  tag {
    key                 = "managed-by"
    value               = "atlas"
    propagate_at_launch = true
  }
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [desired_capacity]
  }
}
