"""Makes macOS/Extension/SkinModel.mlpackage (Core ML) from the WebGL engine's .tflite model, op by op.
Same weights, stored as 16-bit floats. Output: skin = P(body-skin) + P(face-skin), 1x1x256x256.

    pip install coremltools==9.0 tflite numpy
    python3 scripts/convert_skin_model.py Shared/Extension/ondevice/selfie_multiclass_256x256.tflite /tmp 1 16
    -> /tmp/skin_b1_f16.mlpackage, shipped as SkinModel.mlpackage (then run scripts/test_native_engine.sh)

Tensors are kept NCHW; reshape/transpose/softmax/sum are expressed on NHWC and converted back
(coremltools' pass pipeline cancels the redundant transposes)."""
import sys, numpy as np, tflite, coremltools as ct
from coremltools.converters.mil import Builder as mb
from coremltools.converters.mil.mil import types
path, out, N, prec = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
m = tflite.Model.GetRootAs(open(path,'rb').read(),0); g = m.Subgraphs(0)
ON = {v:k for k,v in vars(tflite.BuiltinOperator).items() if isinstance(v,int)}
DT = {tflite.TensorType.FLOAT32:np.float32, tflite.TensorType.INT32:np.int32, tflite.TensorType.FLOAT16:np.float16}
def const(i):
    t=g.Tensors(i); b=m.Buffers(t.Buffer())
    if b.DataLength()==0: return None
    return b.DataAsNumpy().tobytes() and np.frombuffer(b.DataAsNumpy().tobytes(),DT[t.Type()]).reshape(t.ShapeAsNumpy() if t.ShapeLength() else ()).copy()
def shape(i): return [int(v) for v in g.Tensors(i).ShapeAsNumpy()]
def opt(o,cls): p=cls(); t=o.BuiltinOptions(); p.Init(t.Bytes,t.Pos); return p
def act(x,f):
    assert f in (0,1), f          # none / relu
    return mb.relu(x=x) if f==1 else x
def same(inp,k,s):
    r=[]
    for i,kk,ss in zip(inp,k,s):
        o=-(-i//ss); p=max((o-1)*ss+kk-i,0); r+= [p//2, p-p//2]
    return r
nhwc=lambda x: mb.transpose(x=x,perm=[0,2,3,1]); nchw=lambda x: mb.transpose(x=x,perm=[0,3,1,2])

@mb.program(input_specs=[mb.TensorSpec(shape=(N,3,256,256),dtype=types.fp32)], opset_version=ct.target.macOS14)
def prog(image):
    v={int(g.InputsAsNumpy()[0]): mb.sub(x=mb.mul(x=image,y=np.float32(2/255)),y=np.float32(1))}
    for k in range(g.OperatorsLength()):
        o=g.Operators(k); oc=m.OperatorCodes(o.OpcodeIndex()); n=ON[max(oc.BuiltinCode(),oc.DeprecatedBuiltinCode())]
        I=[int(a) for a in o.InputsAsNumpy()]; O=int(o.OutputsAsNumpy()[0])
        if n in('CONV_2D','DEPTHWISE_CONV_2D'):
            dw=n[0]=='D'; p=opt(o,tflite.DepthwiseConv2DOptions if dw else tflite.Conv2DOptions)
            w=const(I[1]); w=w.transpose(3,0,1,2) if dw else w.transpose(0,3,1,2)   # OIHW
            h=shape(I[0]); s=[p.StrideH(),p.StrideW()]; assert p.DilationHFactor()==1
            pad=same(h[1:3],w.shape[2:],s) if p.Padding()==0 else [0]*4
            x=mb.conv(x=v[I[0]],weight=w,bias=const(I[2]),strides=s,pad_type='custom',pad=pad,groups=h[3] if dw else 1)
            v[O]=act(x,p.FusedActivationFunction())
        elif n in('ADD','MUL'):
            f=mb.add if n=='ADD' else mb.mul; a=[]
            for i in I:
                c=const(i); a.append(v[i] if c is None else (c.reshape(1,-1,1,1) if c.ndim==1 else c.transpose(0,3,1,2)))
            v[O]=f(x=a[0],y=a[1])
        elif n=='TRANSPOSE':
            v[O]=nchw(mb.transpose(x=nhwc(v[I[0]]),perm=[int(q) for q in const(I[1])]))
        elif n=='RESHAPE':
            t=[int(q) for q in const(I[1])]; t[0]=t[0] if t[0]<0 else t[0]*N
            v[O]=nchw(mb.reshape(x=nhwc(v[I[0]]),shape=t))
        elif n=='SOFTMAX': v[O]=mb.softmax(x=v[I[0]],axis=1)        # last NHWC axis = channels
        elif n=='SUM':
            ax=int(const(I[1])); v[O]=mb.reduce_sum(x=v[I[0]],axes=[{0:0,1:2,2:3,3:1,-1:1,-2:3}[ax]],keep_dims=True)
        elif n=='RESIZE_BILINEAR':
            t=const(I[1]); v[O]=mb.resize_bilinear(x=v[I[0]],target_size_height=int(t[0]),target_size_width=int(t[1]),sampling_mode='UNALIGN_CORNERS')
        elif n=='RESIZE_NEAREST_NEIGHBOR':
            t=const(I[1]); h=shape(I[0]); assert t[0]%h[1]==0           # whole factors: same as plain repetition
            v[O]=mb.upsample_nearest_neighbor(x=v[I[0]],scale_factor_height=int(t[0]//h[1]),scale_factor_width=int(t[1]//h[2]))
        elif n=='TRANSPOSE_CONV':
            p=opt(o,tflite.TransposeConvOptions); w=const(I[1])          # O,H,W,I ; kernel 2 stride 2: SAME = no padding
            assert w.shape[1:3]==(2,2) and p.StrideW()==2
            v[O]=mb.conv_transpose(x=v[I[2]],weight=w.transpose(3,0,1,2),bias=const(I[3]),strides=[2,2],pad_type='valid')
        else: raise SystemExit(n)
    z=mb.softmax(x=v[int(g.OutputsAsNumpy()[0])],axis=1)
    z=mb.slice_by_index(x=z,begin=[0,2,0,0],end=[N,4,256,256])
    return mb.reduce_sum(x=z,axes=[1],keep_dims=True,name='skin')

mod=ct.convert(prog,minimum_deployment_target=ct.target.macOS14,compute_units=ct.ComputeUnit.CPU_ONLY,
    compute_precision=ct.precision.FLOAT16 if prec=='16' else ct.precision.FLOAT32,
    inputs=[ct.TensorType(name='image',shape=(N,3,256,256),dtype=np.float32)],
    outputs=[ct.TensorType(name='skin',dtype=np.float32)])
f=f'{out}/skin_b{N}_f{prec}.mlpackage'; mod.save(f)
import collections; print(f, dict(collections.Counter(op.op_type for op in mod._mil_program.functions['main'].operations if op.op_type!='const')))
