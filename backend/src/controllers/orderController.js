const Order = require('../models/Order');
const FoodItem = require('../models/FoodItem');

const STATUSES = ['Placed', 'Preparing', 'Ready', 'Completed', 'Cancelled'];

// Order Priority Algorithm: the longer an order waits, the higher its priority
const getPriority = (minutesWaiting) => {
  if (minutesWaiting > 30) return 'HIGH';
  if (minutesWaiting >= 15) return 'MEDIUM';
  return 'LOW';
};

// POST /api/orders   body: { items: [{ food, quantity }], paymentMethod }
const placeOrder = async (req, res) => {
  try {
    const { items, paymentMethod } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Order must contain at least one item' });
    }
    for (const item of items) {
      if (!item.food || !Number.isInteger(item.quantity) || item.quantity < 1) {
        return res
          .status(400)
          .json({ message: 'Each item needs a food id and a quantity of at least 1' });
      }
    }

    const foods = await FoodItem.find({ _id: { $in: items.map((i) => i.food) } });
    const foodMap = new Map(foods.map((f) => [f._id.toString(), f]));

    // Cart Total Calculation: price x quantity for each item, then add them up
    const orderItems = [];
    let totalAmount = 0;

    for (const item of items) {
      const food = foodMap.get(String(item.food));
      if (!food) {
        return res.status(404).json({ message: 'One of the food items was not found' });
      }
      if (!food.isAvailable) {
        return res.status(400).json({ message: `${food.name} is currently unavailable` });
      }

      const subtotal = food.price * item.quantity;
      totalAmount += subtotal;
      orderItems.push({
        food: food._id,
        name: food.name,
        price: food.price,
        quantity: item.quantity,
        subtotal,
      });
    }

    const order = await Order.create({
      user: req.user._id,
      items: orderItems,
      totalAmount,
      paymentMethod: paymentMethod || 'Cash',
    });

    res.status(201).json(order);
  } catch (error) {
    if (error.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid food id' });
    }
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: error.message });
  }
};

// GET /api/orders/my  (the logged-in user's order history)
const getMyOrders = async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user._id }).sort('-createdAt');
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /api/orders/:id  (owner or admin)
const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).populate('user', 'name email');
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const isOwner = order.user._id.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not allowed to view this order' });
    }

    res.json(order);
  } catch (error) {
    if (error.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid order id' });
    }
    res.status(500).json({ message: error.message });
  }
};

// GET /api/orders?status=Placed  (admin: all orders, with waiting time and priority)
const getAllOrders = async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = req.query.status;

    const orders = await Order.find(filter)
      .populate('user', 'name email')
      .sort('createdAt')
      .lean();

    const now = Date.now();
    const result = orders.map((order) => {
      const isActive = ['Placed', 'Preparing'].includes(order.status);
      const minutesWaiting = Math.floor((now - new Date(order.createdAt).getTime()) / 60000);
      return {
        ...order,
        minutesWaiting: isActive ? minutesWaiting : null,
        priority: isActive ? getPriority(minutesWaiting) : null,
      };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// PUT /api/orders/:id/status  body: { status }  (admin)
const updateOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ message: `Status must be one of: ${STATUSES.join(', ')}` });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    order.status = status;
    if (status === 'Completed') order.paymentStatus = 'Paid'; // cash is paid at pickup
    await order.save();

    res.json(order);
  } catch (error) {
    if (error.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid order id' });
    }
    res.status(500).json({ message: error.message });
  }
};

// PUT /api/orders/:id/cancel  (owner, only while still "Placed")
const cancelOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    if (order.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not allowed to cancel this order' });
    }
    if (order.status !== 'Placed') {
      return res.status(400).json({ message: 'Only orders that are still Placed can be cancelled' });
    }

    order.status = 'Cancelled';
    await order.save();
    res.json(order);
  } catch (error) {
    if (error.name === 'CastError') {
      return res.status(400).json({ message: 'Invalid order id' });
    }
    res.status(500).json({ message: error.message });
  }
};

// GET /api/orders/popular  (Popular Food Ranking: most ordered items first)
const getPopularFoods = async (req, res) => {
  try {
    const popular = await Order.aggregate([
      { $match: { status: { $ne: 'Cancelled' } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.food',
          name: { $first: '$items.name' },
          totalOrdered: { $sum: '$items.quantity' },
        },
      },
      { $sort: { totalOrdered: -1 } },
      { $limit: 5 },
    ]);
    res.json(popular);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  placeOrder,
  getMyOrders,
  getOrderById,
  getAllOrders,
  updateOrderStatus,
  cancelOrder,
  getPopularFoods,
};