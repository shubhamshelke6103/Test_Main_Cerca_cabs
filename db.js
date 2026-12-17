const mongoose = require('mongoose');
const logger = require('./utils/logger');


mongoose.connection.on('connected', () => {
    logger.info('🟢 MongoDB connected');
});

mongoose.connection.on('error', (error) => {
    logger.error('🔴 MongoDB connection error:', error);
});

mongoose.connection.on('disconnected', () => {
    logger.warn('⚠️ MongoDB disconnected');
});

const connectDB = async () => {
    try {
        const mongoUri = process.env.MONGODB_URI;
        if (!mongoUri) throw new Error('MONGODB_URI is required. Set it in .env (for local dev replica set: mongodb://127.0.0.1:27017/cerca?replicaSet=cercaLocal)');
        await mongoose.connect(mongoUri, {
            useNewUrlParser: true,
            useUnifiedTopology: true,
        });
        logger.info('✅ MongoDB connection established');
    } catch (error) {
        logger.error('❌ MongoDB connection failed:', error);
        throw error;
    }
};

module.exports = { connectDB };
