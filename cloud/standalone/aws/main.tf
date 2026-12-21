terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}
provider "aws" {
  region = "ap-south-1"
}
variable "public_subnet_id" {
  type = string
}
variable "security_group_id" {
  type = string
}
variable "arm64_ami" {
  type = string
}
variable "amd64_ami" {
  type    = string
  default = ""
}
resource "aws_instance" "atlas" {
  for_each = var.amd64_ami == "" ? toset(["arm64"]) : toset(["arm64", "amd64"])

  ami                         = each.key == "arm64" ? var.arm64_ami : var.amd64_ami
  instance_type               = each.key == "arm64" ? "t4g.small" : "t3a.small"
  subnet_id                   = var.public_subnet_id
  vpc_security_group_ids      = [var.security_group_id]
  associate_public_ip_address = true
  credit_specification {
    cpu_credits = "standard"
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  root_block_device {
    volume_type = "gp3"
    volume_size = 16
    encrypted   = true
  }
  tags = {
    Name      = "atlas-${each.key}"
    AtlasRole = "aws-${each.key}"
  }
  lifecycle {
    prevent_destroy = true
  }
}
resource "aws_eip" "edge" {
  instance = aws_instance.atlas["arm64"].id
  domain   = "vpc"
}
output "instance_ids" {
  value = { for arch, vm in aws_instance.atlas : arch => vm.id }
}
output "edge_ip" {
  value = aws_eip.edge.public_ip
}
