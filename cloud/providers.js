'use strict'
const {check}=require('../local/plan')

class ComputeProvider {
  constructor(pool,options={}){
    this.pool=pool
    this.write=options.write===true
  }
  async describe(){throw Error('Pool inventory unavailable')}
  async provisionNode(expected){
    check(this.write,'Scaling disabled')
    const {size,ids}=await this.describe()
    check(size===expected && size===ids.length && size<this.pool.max,'Pool changed or full')
    return this.grow(size+1)
  }
  async terminateNode(id,expected){
    check(this.write,'Scaling disabled')
    const {size,ids}=await this.describe()
    check(size===expected && size===ids.length && size>this.pool.min && ids.includes(id),'Pool changed or protected')
    return this.remove(id)
  }
}
class AWSComputeProvider extends ComputeProvider {
  constructor(pool,options={}){
    super(pool,options)
    const sdk=require('@aws-sdk/client-auto-scaling')
    this.sdk=sdk
    this.client=options.client||new sdk.AutoScalingClient({region:pool.region,maxAttempts:2})
  }
  async describe(){
    const result=await this.client.send(new this.sdk.DescribeAutoScalingGroupsCommand({AutoScalingGroupNames:[this.pool.name]}))
    const g=result.AutoScalingGroups?.[0]
    check(g?.AutoScalingGroupName===this.pool.name && !g.MixedInstancesPolicy &&
      g.MinSize<=this.pool.min && g.MaxSize>=this.pool.max,'Expected a dedicated fixed-type AWS group with compatible limits')
    return {size:g.DesiredCapacity,ids:g.Instances.filter(i=>i.LifecycleState==='InService'&&i.HealthStatus==='Healthy').map(i=>i.InstanceId)}
  }
  grow(size){
    return this.client.send(new this.sdk.SetDesiredCapacityCommand({AutoScalingGroupName:this.pool.name,DesiredCapacity:size,HonorCooldown:true}))
  }
  remove(id){
    return this.client.send(new this.sdk.TerminateInstanceInAutoScalingGroupCommand({InstanceId:id,ShouldDecrementDesiredCapacity:true}))
  }
}
class AzureComputeProvider extends ComputeProvider {
  constructor(pool,options={}){
    super(pool,options)
    const {ComputeManagementClient}=require('@azure/arm-compute')
    const {DefaultAzureCredential}=require('@azure/identity')
    this.client=options.client||new ComputeManagementClient(new DefaultAzureCredential(),options.subscription)
    this.args=[options.resourceGroup,pool.name]
  }
  async describe(){
    const g=await this.client.virtualMachineScaleSets.get(...this.args)
    check(g.location===this.pool.region && g.orchestrationMode==='Uniform' && !g.virtualMachineProfile?.priorityMixPolicy,'Expected a dedicated uniform Azure scale set')
    const ids=[]
    for await(const vm of this.client.virtualMachineScaleSetVMs.list(...this.args)){
      if(vm.provisioningState==='Succeeded')ids.push(vm.instanceId)
    }
    return {size:g.sku.capacity,ids}
  }
  grow(capacity){return this.client.virtualMachineScaleSets.update(...this.args,{sku:{capacity}}).pollUntilDone()}
  remove(id){return this.client.virtualMachineScaleSets.deleteInstances(...this.args,{instanceIds:[id]}).pollUntilDone()}
}
class GCPComputeProvider extends ComputeProvider {
  constructor(pool,options={}){
    super(pool,options)
    const {InstanceGroupManagersClient}=require('@google-cloud/compute').v1
    this.client=options.client||new InstanceGroupManagersClient({projectId:options.project})
    this.args={project:options.project,zone:pool.region,instanceGroupManager:pool.name}
  }
  async describe(){
    const [g]=await this.client.get(this.args)
    const ids=[]
    for await(const vm of this.client.listManagedInstancesAsync(this.args)){
      if(vm.currentAction==='NONE' && vm.instanceStatus==='RUNNING')ids.push(vm.instance.split('/').pop())
    }
    return {size:g.targetSize,ids}
  }
  grow(size){return this.client.resize({...this.args,size})}
  remove(id){
    const instance='zones/'+this.args.zone+'/instances/'+id
    return this.client.deleteInstances({...this.args,instanceGroupManagersDeleteInstancesRequestResource:{instances:[instance]}})
  }
}
class SimulatedProvider extends ComputeProvider {
  constructor(pool){super(pool,{write:true});this.ids=[];this.next=0}
  async describe(){return {size:this.ids.length,ids:[...this.ids]}}
  grow(){this.ids.push('test-'+(++this.next))}
  remove(id){this.ids=this.ids.filter(x=>x!==id)}
}
const types={aws:AWSComputeProvider,azure:AzureComputeProvider,gcp:GCPComputeProvider}
function providers(config){
  return config.pools.map(pool=>config.simulated?new SimulatedProvider(pool):config.standalone?new (require('./standalone').Standalone)(pool,config):new types[pool.provider](pool,config))
}
module.exports={ComputeProvider,AWSComputeProvider,AzureComputeProvider,GCPComputeProvider,SimulatedProvider,providers}
